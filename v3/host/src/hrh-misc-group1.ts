/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  create,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import type {
  Annotation,
  ContentPart,
  ReadCursor,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DispatchSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";

import {
  AgentPresenceState,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  AgentSessionState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Artifact,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ContentEvictedSchema,
  IntegrityViolationSchema,
  QuotaExceededSchema,
  UntrustedBundleSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import type {
  ClientHello,
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  DurableContentEvictedError,
  DurableArtifactQuotaError,
  DurableLedgerInvariantError,
  DurableTransferIntegrityError,
} from "./durable-space-ledger.ts";

import {
  BundleCoordinatorError,
} from "./host-bundle-coordinator.ts";
import {
  BridgeGrantDeniedError,
  BridgeSourceGapError,
  BridgeTransitionError,
  BridgeValidationError,
} from "./bridge-service.ts";

import {
  DerivedHostHealthSnapshot,
  HEALTH_DIAGNOSTIC_REF,
  HOST_HEALTH_DIAGNOSTICS,
  HOST_HEALTH_SUBSYSTEMS,
  HostAuthorizationPolicy,
  HostHealthReading,
  HostHealthSubsystemRef,
  RoutedRequest,
} from "./host-router.ts";

import {
  HostCursor,
  parseCursor,
  validUid,
} from "./hrh-misc-group0.ts";

export function deriveHostHealthSnapshot(
  configuredSubsystemRefs: readonly HostHealthSubsystemRef[],
  readings: readonly HostHealthReading[],
): DerivedHostHealthSnapshot | Error {
  const configured = configuredHealthSubsystems(configuredSubsystemRefs);
  if (configured instanceof Error || readings.length !== configured.size) return new Error(
    "health readings do not match configured subsystems",
  );
  const byRef = new Map<HostHealthSubsystemRef, HostHealthReading>();
  for (const reading of readings) {
    if (
      !configured.has(reading.subsystemRef) || byRef.has(reading.subsystemRef) ||
      ![HealthState.HEALTHY, HealthState.DEGRADED, HealthState.UNAVAILABLE].includes(reading.state) ||
      (reading.diagnosticRef !== undefined &&
        (new TextEncoder().encode(reading.diagnosticRef).byteLength > 64 ||
          !HEALTH_DIAGNOSTIC_REF.test(reading.diagnosticRef) ||
          !(HOST_HEALTH_DIAGNOSTICS[reading.subsystemRef] as readonly string[])
            .includes(reading.diagnosticRef)))
    ) return new Error("invalid health reading");
    byRef.set(reading.subsystemRef, reading);
  }
  const subsystems = HOST_HEALTH_SUBSYSTEMS.flatMap((entry) => {
    const reading = byRef.get(entry.subsystemRef);
    return reading === undefined ? [] : [reading];
  });
  const required = new Set<HostHealthSubsystemRef>(HOST_HEALTH_SUBSYSTEMS
    .filter((entry) => entry.required)
    .map((entry) => entry.subsystemRef));
  if (subsystems.some((reading) =>
    required.has(reading.subsystemRef) && reading.state === HealthState.UNAVAILABLE
  )) return { state: HealthState.UNAVAILABLE, subsystems };
  if (subsystems.some((reading) =>
    reading.state === HealthState.DEGRADED || reading.state === HealthState.UNAVAILABLE
  )) return { state: HealthState.DEGRADED, subsystems };
  return { state: HealthState.HEALTHY, subsystems };
}

export function configuredHealthSubsystems(
  refs: readonly HostHealthSubsystemRef[],
): Set<HostHealthSubsystemRef> | Error {
  const registry = new Set<HostHealthSubsystemRef>(
    HOST_HEALTH_SUBSYSTEMS.map((entry) => entry.subsystemRef),
  );
  const configured = new Set<HostHealthSubsystemRef>();
  for (const ref of refs) {
    if (!registry.has(ref) || configured.has(ref)) return new Error("invalid configured subsystem");
    configured.add(ref);
  }
  if (HOST_HEALTH_SUBSYSTEMS.some((entry) =>
    entry.required && !configured.has(entry.subsystemRef)
  )) return new Error("required configured subsystem is missing");
  return configured;
}

export function hasDuplicateCapabilityRequests(clientHello: ClientHello): boolean {
  const seen = new Set<string>();
  for (const capability of clientHello.requestedCapabilities) {
    if (capability.name.length === 0 || capability.version === 0) return true;
    const key = capabilityKey(capability.name, capability.version);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function unpackRequest<Desc extends DescMessage>(
  request: Request,
  schema: Desc,
): MessageShape<Desc> | Error {
  const expectedTypeUrl = `type.googleapis.com/${schema.typeName}`;
  if (request.payload?.typeUrl !== expectedTypeUrl) {
    return new Error(`payload type must be ${expectedTypeUrl}`);
  }
  try {
    const value = anyUnpack(request.payload, schema);
    return value ?? new Error(`payload is not a valid ${schema.typeName}`);
  } catch {
    return new Error(`payload is not a valid ${schema.typeName}`);
  }
}

export function routedPayload<Desc extends DescMessage>(
  requestUid: string,
  schema: Desc,
  payload: MessageShape<Desc>,
): RoutedRequest {
  return {
    response: create(ResponseSchema, {
      requestUid,
      result: { case: "payload", value: anyPack(schema, payload) },
    }),
    events: [],
  };
}

export function routedError(requestUid: string, error: ProtocolError): RoutedRequest {
  return {
    response: create(ResponseSchema, {
      requestUid,
      result: { case: "error", value: error },
    }),
    events: [],
  };
}

export function invalidPayload(requestUid: string, message: string): RoutedRequest {
  return routedError(
    requestUid,
    protocolError(ErrorCode.INVALID_ARGUMENT, message),
  );
}

export function notFound(requestUid: string, entity: string): RoutedRequest {
  return routedError(
    requestUid,
    protocolError(ErrorCode.NOT_FOUND, `${entity} was not found`),
  );
}

export function bridgeFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof BridgeGrantDeniedError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.PERMISSION_DENIED, "Bridge authority was denied"),
    );
  }
  if (error instanceof BridgeValidationError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.INVALID_ARGUMENT, error.message),
    );
  }
  if (error instanceof BridgeSourceGapError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.FAILED_PRECONDITION, "Bridge source history is unavailable"),
    );
  }
  if (error instanceof BridgeTransitionError) {
    return routedError(
      requestUid,
      protocolError(
        error.reason === "not_found" ? ErrorCode.NOT_FOUND : ErrorCode.FAILED_PRECONDITION,
        error.reason === "not_found" ? "Bridge was not found" : "Bridge transition conflicts",
      ),
    );
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "durable Bridge operation failed"),
  );
}

export function lifecycleFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableLedgerInvariantError) {
    if (error.message.includes("idempotency key was already used")) {
      return invalidPayload(requestUid, "idempotency key conflicts");
    }
    if (error.message.includes("belongs to another Space")) {
      return invalidPayload(requestUid, error.message);
    }
    if (
      error.message.includes("Space is not active") ||
      error.message.includes("Space has live ledger producers") ||
      error.message.includes("DeleteSpace requires an archived Space")
    ) {
      return routedError(
        requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, error.message),
      );
    }
    if (error.message.includes("does not exist")) {
      return notFound(requestUid, "resource");
    }
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "durable Host lifecycle operation failed"),
  );
}

export function artifactFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableContentEvictedError) {
    const value = protocolError(ErrorCode.FAILED_PRECONDITION, error.message);
    value.details.push(anyPack(ContentEvictedSchema, create(ContentEvictedSchema, {
      artifactUid: error.artifactUid,
      version: error.version,
    })));
    return routedError(requestUid, value);
  }
  if (error instanceof DurableArtifactQuotaError) {
    const detail = create(QuotaExceededSchema, {
      spaceUid: error.spaceUid, quotaBytes: error.quotaBytes,
      usedBytes: error.usedBytes, requestedBytes: error.requestedBytes,
    });
    const value = protocolError(ErrorCode.RESOURCE_EXHAUSTED, error.message);
    value.details.push(anyPack(QuotaExceededSchema, detail));
    return routedError(requestUid, value);
  }
  if (error instanceof DurableLedgerInvariantError) {
    if (error.message.includes("does not exist")) return notFound(requestUid, "Artifact resource");
    if (
      error.message.includes("archived") || error.message.includes("evicted") ||
      error.message.includes("Space is not active")
    ) return routedError(requestUid, protocolError(ErrorCode.FAILED_PRECONDITION, error.message));
    return invalidPayload(requestUid, error.message);
  }
  return routedError(requestUid, protocolError(ErrorCode.INTERNAL, "durable Artifact operation failed"));
}

export function transferFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableTransferIntegrityError) {
    const detail = create(IntegrityViolationSchema, {
      expectedSha256: error.expectedSha256, actualSha256: error.actualSha256,
      expectedSizeBytes: error.expectedSizeBytes, actualSizeBytes: error.actualSizeBytes,
    });
    const value = protocolError(ErrorCode.INVALID_ARGUMENT, error.message);
    value.details.push(anyPack(IntegrityViolationSchema, detail));
    return routedError(requestUid, value);
  }
  if (error instanceof DurableArtifactQuotaError) return artifactFailure(requestUid, error);
  if (error instanceof DurableLedgerInvariantError) {
    if (error.message.includes("another principal")) {
      return routedError(requestUid, protocolError(ErrorCode.PERMISSION_DENIED, error.message));
    }
    if (error.message.includes("does not exist") || error.message.includes("expired")) {
      return notFound(requestUid, "Transfer");
    }
    if (
      error.message.includes("incomplete") || error.message.includes("cannot be") ||
      error.message.includes("not open") || error.message.includes("not an artifact upload")
    ) return routedError(requestUid, protocolError(ErrorCode.FAILED_PRECONDITION, error.message));
    return invalidPayload(requestUid, error.message);
  }
  return routedError(requestUid, protocolError(ErrorCode.INTERNAL, "durable Transfer operation failed"));
}

export function bundleFailure(requestUid: string, error: unknown): RoutedRequest {
  if (!(error instanceof BundleCoordinatorError)) {
    return routedError(requestUid, protocolError(
      ErrorCode.INTERNAL,
      "Host Bundle operation failed",
    ));
  }
  const code = error.kind === "unsupported-version"
    ? ErrorCode.UNSUPPORTED_VERSION
    : error.kind === "failed-precondition" || error.kind === "untrusted-signer"
      ? ErrorCode.FAILED_PRECONDITION
      : error.kind === "already-exists"
        ? ErrorCode.ALREADY_EXISTS
        : error.kind === "resource-exhausted"
          ? ErrorCode.RESOURCE_EXHAUSTED
          : ErrorCode.INVALID_ARGUMENT;
  const value = protocolError(code, error.message);
  if (error.kind === "untrusted-signer" && error.untrusted !== undefined) {
    value.details.push(anyPack(UntrustedBundleSchema, create(UntrustedBundleSchema, {
      signingKeyFingerprintSha256: error.untrusted.signingKeyFingerprintSha256,
      spaceUid: error.untrusted.spaceUid,
      recordCount: error.untrusted.recordCount,
    })));
  }
  return routedError(requestUid, value);
}

export function protocolError(
  code: ErrorCode,
  message: string,
  retryable = false,
): ProtocolError {
  return create(ErrorSchema, { code, message, retryable });
}

export function terminalTurnStatus(status: TurnStatus): boolean {
  return [
    TurnStatus.COMPLETED,
    TurnStatus.FAILED,
    TurnStatus.CANCELLED,
    TurnStatus.REJECTED,
  ].includes(status);
}

export function capabilityKey(name: string, version: number): string {
  return `${name}/${version}`;
}

export function streamKey(stream: MessageShape<typeof StreamRefSchema>): string {
  return `${stream.kind}:${stream.scopeUid}`;
}

export function annotationCursorKey(annotation: Annotation): string {
  return [
    annotation.turnUid,
    annotation.kind.toString().padStart(4, "0"),
    annotation.participantUid,
    annotation.reaction ?? "",
  ].join("\u0000");
}

export function readCursorKey(cursor: ReadCursor): string {
  return `${cursor.participantUid}\u0000${cursor.threadUid}`;
}

export function boundedUint32(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("attention count is invalid");
  }
  return Math.min(value, 0xffff_ffff);
}

export function agentPresenceState(
  state: AgentSessionState,
): AgentPresenceState | undefined {
  switch (state) {
    case AgentSessionState.STARTING:
    case AgentSessionState.READY:
      return AgentPresenceState.IDLE;
    case AgentSessionState.RUNNING:
    case AgentSessionState.INTERRUPTING:
      return AgentPresenceState.WORKING;
    case AgentSessionState.WAITING_ASK:
      return AgentPresenceState.WAITING_ASK;
    case AgentSessionState.FAILED:
    case AgentSessionState.DISCONNECTED:
      return AgentPresenceState.DISCONNECTED;
    case AgentSessionState.COMPLETED:
    case AgentSessionState.ARCHIVED:
      return undefined;
    case AgentSessionState.UNSPECIFIED:
      throw new DurableLedgerInvariantError(
        "AgentSession Attention state is unspecified",
      );
  }
}

export function agentPresenceRank(state: AgentPresenceState): number {
  switch (state) {
    case AgentPresenceState.WAITING_ASK:
      return 0;
    case AgentPresenceState.WORKING:
      return 1;
    case AgentPresenceState.IDLE:
      return 2;
    case AgentPresenceState.DISCONNECTED:
      return 3;
    case AgentPresenceState.UNSPECIFIED:
      throw new DurableLedgerInvariantError(
        "AgentSession activity state is unspecified",
      );
  }
}

export function attentionThreadKey(spaceUid: string, threadUid: string): string {
  return `${spaceUid}\u0000${threadUid}`;
}

export function compareTimestampDescending(
  left: MessageShape<typeof TimestampSchema> | undefined,
  right: MessageShape<typeof TimestampSchema> | undefined,
): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  if (left.seconds !== right.seconds) return left.seconds > right.seconds ? -1 : 1;
  return right.nanos - left.nanos;
}

export function attentionEventThreadUid(
  envelope: EventEnvelope,
  turns: ReadonlyMap<string, Turn>,
  dispatches: ReadonlyMap<string, MessageShape<typeof DispatchSchema>>,
  asks: ReadonlyMap<string, { readonly threadUid: string }>,
): string | undefined {
  if (envelope.event.case !== "ledger") return undefined;
  const event = envelope.event.value.event;
  switch (event.case) {
    case "threadCreated":
    case "threadUpdated":
      return event.value.thread?.threadUid;
    case "dispatchCreated":
      return event.value.inputTurn?.threadUid;
    case "dispatchStatusChanged":
      return dispatches.get(event.value.dispatchUid)?.threadUid;
    case "turnStarted":
      return event.value.turn?.threadUid;
    case "partAdded":
    case "partDelta":
    case "partUpdated":
    case "turnCompleted":
    case "turnFailed":
    case "turnCancelled":
    case "turnRejected":
    case "turnRetrying":
    case "guardrailRaised":
      return turns.get(event.value.turnUid)?.threadUid;
    case "annotationChanged":
      return event.value.annotation === undefined
        ? undefined
        : turns.get(event.value.annotation.turnUid)?.threadUid;
    case "askRaised":
      return event.value.ask?.threadUid;
    case "askResolved":
      return asks.get(event.value.askUid)?.threadUid;
    case "budgetThresholdReached":
    case undefined:
      return undefined;
  }
}

export function timestampFilter(value: MessageShape<typeof TimestampSchema>): readonly [string, number] {
  return [value.seconds.toString(), value.nanos];
}

export function uniqueUtf8(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareUtf8);
}

export function compareArtifactOrderToCursor(
  artifact: Artifact,
  createdAt: MessageShape<typeof TimestampSchema>,
  artifactUid: string,
): number {
  return compareTimestampDescending(artifact.createdAt, createdAt) ||
    compareUtf8(artifact.artifactUid, artifactUid);
}

export function compareTimestamp(
  left: MessageShape<typeof TimestampSchema>,
  right: MessageShape<typeof TimestampSchema>,
): number {
  if (left.seconds !== right.seconds) return left.seconds < right.seconds ? -1 : 1;
  return left.nanos - right.nanos;
}

export function canonicalizeContentPartJson(parts: readonly ContentPart[]): void {
  for (const part of parts) {
    if (part.part.case === "extension") {
      part.part.value.payload = canonicalJson(part.part.value.payload) as
        typeof part.part.value.payload;
    } else if (part.part.case === "toolUse") {
      part.part.value.input = canonicalJson(part.part.value.input) as
        typeof part.part.value.input;
      canonicalizeContentPartJson(part.part.value.resultParts);
    }
  }
}

export function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort((left, right) => compareUtf8(left, right))
      .map((key) => [key, canonicalJson(record[key])]),
  );
}

export function compareUtf8(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const length = Math.min(leftBytes.byteLength, rightBytes.byteLength);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.byteLength - rightBytes.byteLength;
}

export function encodeCursor(key: Uint8Array, cursor: HostCursor): string {
  const payload = Buffer.from(cursorBytes(cursor)).toString("base64url");
  const signature = createHmac("sha256", key).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function decodeCursor(key: Uint8Array, token: string): HostCursor | Error {
  try {
    const parts = token.split(".");
    if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
      return new Error("cursor framing is invalid");
    }
    const [payload, signature] = parts as [string, string];
    const signatureBytes = Buffer.from(signature, "base64url");
    if (
      signatureBytes.toString("base64url") !== signature ||
      signatureBytes.byteLength !== 32
    ) {
      return new Error("cursor signature is invalid");
    }
    const expected = createHmac("sha256", key).update(payload).digest();
    if (!timingSafeEqual(signatureBytes, expected)) {
      return new Error("cursor signature is invalid");
    }
    const payloadBytes = Buffer.from(payload, "base64url");
    if (payloadBytes.toString("base64url") !== payload) {
      return new Error("cursor payload encoding is noncanonical");
    }
    const parsed: unknown = JSON.parse(payloadBytes.toString("utf8"));
    const cursor = parseCursor(parsed);
    if (cursor instanceof Error || !bytesEqual(payloadBytes, cursorBytes(cursor))) {
      return new Error("cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("cursor is invalid");
  }
}

export function cursorBytes(cursor: HostCursor): Uint8Array {
  let values: readonly unknown[];
  switch (cursor.k) {
    case "spaces":
      values = [cursor.v, cursor.k, cursor.p, cursor.r, cursor.f, cursor.l];
      break;
    case "participants":
    case "read-cursors":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.f, cursor.l,
      ];
      break;
    case "snapshot":
      values = [cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.q];
      break;
    case "memory":
    case "artifacts":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.q,
        cursor.f, cursor.t, cursor.n, cursor.l,
      ];
      break;
    case "usage":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.r, cursor.q, cursor.f,
        cursor.a, cursor.t, cursor.n, cursor.l, cursor.o,
      ];
      break;
    case "asks":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.r, cursor.q, cursor.x,
        cursor.f, cursor.l,
      ];
      break;
    case "threads":
    case "annotations":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.q,
        cursor.x, cursor.f, cursor.l,
      ];
      break;
    case "turns":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.q,
        cursor.x, cursor.f, cursor.n, cursor.o, cursor.l,
      ];
      break;
    case "dispatches":
      values = [
        cursor.v, cursor.k, cursor.p, cursor.s, cursor.r, cursor.q,
        cursor.x, cursor.f, cursor.n, cursor.l,
      ];
      break;
  }
  return new TextEncoder().encode(JSON.stringify(values));
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

export function timestamp(date: Date) {
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) throw new TypeError("clock returned invalid time");
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function requireUid(value: string, prefix: string): void {
  if (!validUid(value, prefix)) {
    throw new TypeError(`Host supplied invalid ${prefix}_uid`);
  }
}

export const allowAllAuthorization: HostAuthorizationPolicy = {
  grantCapability: () => true,
  authorize: () => ({ allowed: true }),
};
