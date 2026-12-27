import {
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  InvalidCursorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  ClientHello,
  ServerHello,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  DurableLedgerInvariantError,
  DurableWorkCapacityError,
} from "./durable-space-ledger.ts";
import {
  WorkEffectRuntimeUnavailableError,
  WorkServiceDeniedError,
  WorkServicePromptedError,
} from "./work-service.ts";
import {
  InvalidWorkPageCursorError,
} from "./work-page-cursor.ts";
import {
  PrivateWorkPageLimitError,
} from "./private-work-read-service.ts";
import {
  CORE_ARTIFACTS,
  CORE_ARTIFACTS_VERSION,
  CORE_ASKS,
  CORE_ASKS_VERSION,
  CORE_ATTENTION,
  CORE_ATTENTION_VERSION,
  CORE_BUNDLES,
  CORE_BUNDLES_VERSION,
  CORE_CONVERSATION,
  CORE_CONVERSATION_VERSION,
  CORE_GRANTS,
  CORE_GRANTS_VERSION,
  CORE_HEALTH,
  CORE_HEALTH_VERSION,
  CORE_MEMORY,
  CORE_MEMORY_VERSION,
  CORE_TRANSFER,
  CORE_TRANSFER_VERSION,
  PROFILE_VOICE,
  PROFILE_VOICE_VERSION,
  PROFILE_WORK,
  PROFILE_WORK_VERSION,
  RoutedRequest,
  TRANSPORT_BINARY,
  TRANSPORT_BINARY_VERSION,
} from "./host-router.ts";
import {
  AskPageCursor,
  parseAskSequenceMap,
  validAskOrderKey,
} from "./host-router-helpers-ask.ts";
import {
  MemoryPageCursor,
} from "./host-router-helpers-memory.ts";
import {
  UsagePageCursor,
} from "./host-router-helpers-usage.ts";
import {
  capabilityKey,
  protocolError,
  requireUid,
  routedError,
} from "./hrh-misc-group1.ts";
import {
  type SpacePageCursor,
} from "./y-hrh-misc-group0-group1.ts";

import {
  type ArtifactPageCursor,
  type DispatchPageCursor,
  type ThreadPageCursor,
  type TurnPageCursor,
} from "./z-y-hrh-misc-group0-group0-group1.ts";

export function validateServerHello(hello: ServerHello): void {
  requireUid(hello.hostUid, "host");
  if (
    hello.hostDisplayName.length === 0 ||
    hello.minRevision === 0 ||
    hello.maxRevision < hello.minRevision ||
    hello.authChallenge.byteLength !== 0 ||
    hello.limits === undefined ||
    hello.limits.maxFrameBytes === 0 ||
    hello.limits.maxInflightRequests === 0 ||
    hello.limits.maxSubscriptions === 0 ||
    hello.authSigningAlgorithms.length === 0 ||
    !hello.authSigningAlgorithms.includes(SigningAlgorithm.ED25519) ||
    hello.hostSigningKey === undefined
  ) {
    throw new TypeError("ServerHello template is invalid");
  }
  const capabilities = new Set<string>();
  const streamKinds = new Set<number>();
  for (const capability of hello.capabilities) {
    const key = capabilityKey(capability.name, capability.version);
    if (
      capability.name.length === 0 ||
      capability.version === 0 ||
      capabilities.has(key) ||
      Object.values(capability.limits).some((limit) => limit === 0n) ||
      (key === capabilityKey(CORE_CONVERSATION, CORE_CONVERSATION_VERSION) &&
        (capability.limits.max_page_size === undefined ||
          capability.limits.max_page_size <= 0n ||
          capability.limits.max_page_size > 0xffff_ffffn))
    ) {
      throw new TypeError("ServerHello capability metadata is invalid");
    }
    if (key === capabilityKey(CORE_ATTENTION, CORE_ATTENTION_VERSION)) {
      const attentionLimitNames = Object.keys(capability.limits).sort();
      const requiredAttentionLimitNames = [
        "max_attention_agent_activities",
        "max_attention_agents",
        "max_attention_humans",
        "max_attention_read_cursors",
        "max_attention_recent_results",
        "max_attention_threads",
      ];
      const requiredLimits = [
        capability.limits.max_attention_agents,
        capability.limits.max_attention_agent_activities,
        capability.limits.max_attention_humans,
        capability.limits.max_attention_threads,
        capability.limits.max_attention_read_cursors,
        capability.limits.max_attention_recent_results,
      ];
      const stream = capability.streams[0];
      if (capability.limits.max_attention_observed_sessions !== undefined) {
        requiredAttentionLimitNames.push("max_attention_observed_sessions");
        requiredAttentionLimitNames.sort();
        requiredLimits.push(capability.limits.max_attention_observed_sessions);
      }
      if (
        JSON.stringify(attentionLimitNames) !==
          JSON.stringify(requiredAttentionLimitNames) ||
        (capability.limits.max_attention_observed_sessions ?? 64n) > 64n ||
        requiredLimits.some((limit) =>
          limit === undefined || limit <= 0n || limit > 0xffff_ffffn
        ) ||
        capability.streams.length !== 1 ||
        stream?.kind !== StreamKind.ATTENTION ||
        stream.deliveryClass !== StreamDeliveryClass.SNAPSHOT ||
        stream.retentionFloor?.mode !== StreamRetentionMode.CURRENT_SNAPSHOT ||
        stream.maxQueueEvents !== 1
      ) {
        throw new TypeError("core.attention/1 metadata is invalid");
      }
    }
    if (key === capabilityKey(CORE_ASKS, CORE_ASKS_VERSION)) {
      const names = Object.keys(capability.limits).sort();
      if (
        capability.streams.length !== 0 ||
        JSON.stringify(names) !== JSON.stringify([
          "max_ask_page_size",
          "max_pending_asks_host_wide",
          "max_pending_asks_per_space",
        ]) ||
        names.some((name) => {
          const value = capability.limits[name];
          return value === undefined || value <= 0n || value > 0xffff_ffffn;
        })
      ) {
        throw new TypeError("core.asks/1 metadata is invalid");
      }
    }
    if (key === capabilityKey(CORE_GRANTS, CORE_GRANTS_VERSION)) {
      const stream = capability.streams[0];
      const limitNames = Object.keys(capability.limits).sort();
      if (
        JSON.stringify(limitNames) !== JSON.stringify([
          "max_grant_page_size",
        ]) ||
        capability.limits.max_grant_page_size === undefined ||
        capability.limits.max_grant_page_size <= 0n ||
        capability.limits.max_grant_page_size > 0xffff_ffffn ||
        capability.streams.length !== 1 ||
        stream?.kind !== StreamKind.GRANT_AUDIT ||
        stream.deliveryClass !== StreamDeliveryClass.LOSSLESS ||
        stream.retentionFloor?.mode !==
          StreamRetentionMode.COMPLETE_HISTORY
      ) {
        throw new TypeError("core.grants/1 metadata is invalid");
      }
    }
    if (key === capabilityKey(CORE_MEMORY, CORE_MEMORY_VERSION)) {
      const stream = capability.streams[0];
      if (
        capability.limits.max_page_size === undefined ||
        capability.limits.max_page_size <= 0n ||
        capability.limits.max_page_size > 0xffff_ffffn ||
        capability.limits.max_memory_entry_bytes === undefined ||
        capability.limits.max_memory_entry_bytes <= 0n ||
        capability.streams.length !== 1 ||
        stream?.kind !== StreamKind.MEMORY_EVENTS ||
        stream.deliveryClass !== StreamDeliveryClass.LOSSLESS ||
        stream.retentionFloor?.mode !== StreamRetentionMode.COMPLETE_HISTORY
      ) {
        throw new TypeError("core.memory/1 metadata is invalid");
      }
    }
    if (key === capabilityKey(CORE_ARTIFACTS, CORE_ARTIFACTS_VERSION)) {
      if (
        capability.streams.length !== 0 ||
        capability.limits.max_page_size === undefined ||
        capability.limits.max_page_size <= 0n ||
        capability.limits.max_page_size > 0xffff_ffffn
      ) throw new TypeError("core.artifacts/1 metadata is invalid");
    }
    if (key === capabilityKey(CORE_TRANSFER, CORE_TRANSFER_VERSION)) {
      const stream = capability.streams[0];
      if (
        capability.streams.length !== 1 || stream?.kind !== StreamKind.TRANSFER ||
        stream.deliveryClass !== StreamDeliveryClass.LOSSLESS ||
        stream.retentionFloor?.mode !== StreamRetentionMode.BOUNDED ||
        stream.retentionFloor.minimumAge === undefined ||
        stream.retentionFloor.minimumAge.seconds <= 0n
      ) throw new TypeError("core.transfer/1 metadata is invalid");
    }
    if (key === capabilityKey(CORE_BUNDLES, CORE_BUNDLES_VERSION) &&
      (capability.streams.length !== 0 || Object.keys(capability.limits).length !== 0)) {
      throw new TypeError("core.bundles/1 metadata is invalid");
    }
    if (key === capabilityKey(CORE_HEALTH, CORE_HEALTH_VERSION) &&
      (capability.streams.length !== 0 || Object.keys(capability.limits).length !== 0)) {
      throw new TypeError("core.health/1 metadata is invalid");
    }
    if (key === capabilityKey(TRANSPORT_BINARY, TRANSPORT_BINARY_VERSION) &&
      capability.streams.length !== 0) {
      throw new TypeError("transport.binary/1 metadata is invalid");
    }
    if (key === capabilityKey(PROFILE_VOICE, PROFILE_VOICE_VERSION)) {
      const names = Object.keys(capability.limits).sort();
      if (
        capability.streams.length !== 0 ||
        JSON.stringify(names) !== JSON.stringify([
          "max_capture_duration_ms",
          "max_final_transcript_bytes",
          "max_offline_audio_retention_ms",
          "max_raw_audio_bytes",
          "max_route_candidate_count",
          "max_spoken_text_scalar_count",
          "max_streamed_audio_bytes",
          "max_streamed_audio_duration_ms",
        ]) ||
        names.some((name) => {
          const value = capability.limits[name];
          return value === undefined || value <= 0n;
        }) ||
        capability.limits.max_route_candidate_count! > 0xffff_ffffn ||
        capability.limits.max_spoken_text_scalar_count! > 0xffff_ffffn
      ) {
        throw new TypeError("profile.voice/1 metadata is invalid");
      }
    }
    capabilities.add(key);
    for (const stream of capability.streams) {
      if (
        stream.kind === StreamKind.GRANT_AUDIT &&
        key !== capabilityKey(CORE_GRANTS, CORE_GRANTS_VERSION)
      ) {
        throw new TypeError(
          "Grant-audit stream must be owned by core.grants/1",
        );
      }
      if (
        stream.kind === StreamKind.BOARD_EVENTS &&
        key !== capabilityKey(PROFILE_WORK, PROFILE_WORK_VERSION)
      ) {
        throw new TypeError(
          "Board stream must be owned by profile.work/1",
        );
      }
      if (
        streamKinds.has(stream.kind) ||
        stream.deliveryClass === StreamDeliveryClass.UNSPECIFIED ||
        stream.maxQueueEvents === 0 ||
        stream.maxQueueBytes < BigInt(hello.limits.maxFrameBytes) ||
        stream.retentionFloor === undefined
      ) {
        throw new TypeError("ServerHello stream capability metadata is invalid");
      }
      streamKinds.add(stream.kind);
    }
  }
  if (!capabilities.has(capabilityKey(CORE_HEALTH, CORE_HEALTH_VERSION))) {
    throw new TypeError("ServerHello must offer required core.health/1");
  }
}

export function validClientInfo(clientHello: ClientHello): boolean {
  const client = clientHello.client;
  if (client === undefined || client.clientVersion.length === 0) return false;
  return [
    "spaces-macos",
    "spaces-ios",
    "spaces-ipados",
    "spaces-watchos",
    "spaces-cli",
  ].includes(client.clientType) ||
    /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(client.clientType);
}

export function workFailure(requestUid: string, error: unknown): RoutedRequest {
  if (
    error instanceof WorkServicePromptedError ||
    error instanceof WorkServiceDeniedError
  ) {
    return routedError(requestUid, error.error);
  }
  if (error instanceof WorkEffectRuntimeUnavailableError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, error.message),
    );
  }
  if (error instanceof InvalidWorkPageCursorError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.INVALID_ARGUMENT,
        message: "Work page cursor is invalid",
        retryable: false,
        details: [anyPack(
          InvalidCursorSchema,
          create(InvalidCursorSchema),
        )],
      }),
    );
  }
  if (error instanceof PrivateWorkPageLimitError) {
    return routedError(
      requestUid,
      protocolError(
        error.reason === "exceeds_maximum"
          ? ErrorCode.RESOURCE_EXHAUSTED
          : ErrorCode.INVALID_ARGUMENT,
        error.message,
      ),
    );
  }
  if (error instanceof DurableWorkCapacityError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.RESOURCE_EXHAUSTED, error.message),
    );
  }
  if (error instanceof DurableLedgerInvariantError) {
    const conflict = /revision|transition|ACTIVE|active attempt/.test(
      error.message,
    );
    const idempotency = /idempotency key conflicts|different request/.test(
      error.message,
    );
    return routedError(
      requestUid,
      protocolError(
        idempotency
          ? ErrorCode.INVALID_ARGUMENT
          : conflict
          ? ErrorCode.FAILED_PRECONDITION
          : ErrorCode.INVALID_ARGUMENT,
        error.message,
      ),
    );
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "Work operation failed"),
  );
}

export function validStreamRef(stream: MessageShape<typeof StreamRefSchema>): boolean {
  const prefix = new Map<StreamKind, string>([
    [StreamKind.SPACE_LEDGER, "spc"],
    [StreamKind.GRANT_AUDIT, "host"],
    [StreamKind.BOARD_EVENTS, "spc"],
    [StreamKind.TERMINAL_OUTPUT, "trm"],
    [StreamKind.VOICE_AUDIO, "call"],
    [StreamKind.ATTENTION, "host"],
    [StreamKind.MEMORY_EVENTS, "spc"],
    [StreamKind.TRANSFER, "trf"],
    [StreamKind.PROVIDER_CLIENT, "ags"],
  ]).get(stream.kind);
  return prefix !== undefined && validUid(stream.scopeUid, prefix);
}

export function validTimestamp(value: MessageShape<typeof TimestampSchema>): boolean {
  return value.seconds >= -62_135_596_800n && value.seconds <= 253_402_300_799n &&
    Number.isSafeInteger(value.nanos) && value.nanos >= 0 && value.nanos <= 999_999_999;
}

export type SnapshotCursor = {
  readonly v: 1;
  readonly k: "snapshot";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
};

export type ParticipantPageCursor = {
  readonly v: 1;
  readonly k: "participants";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly f: string;
  readonly l: string;
};

export type AnnotationPageCursor = {
  readonly v: 1;
  readonly k: "annotations";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly q: string;
  readonly x: string;
  readonly f: string;
  readonly l: string;
};

export type ReadCursorPageCursor = {
  readonly v: 1;
  readonly k: "read-cursors";
  readonly p: string;
  readonly s: string;
  readonly r: number;
  readonly f: string;
  readonly l: string;
};

export type HostCursor =
  | SnapshotCursor
  | SpacePageCursor
  | ParticipantPageCursor
  | ThreadPageCursor
  | TurnPageCursor
  | DispatchPageCursor
  | AnnotationPageCursor
  | ReadCursorPageCursor
  | MemoryPageCursor
  | ArtifactPageCursor
  | UsagePageCursor
  | AskPageCursor;

export function parseCursor(value: unknown): HostCursor | Error {
  if (!Array.isArray(value)) return new Error("cursor payload is not an array");
  const [version, kind, principalUid] = value;
  if (
    version !== 1 || typeof kind !== "string" ||
    typeof principalUid !== "string" || !validUid(principalUid, "pri")
  ) return new Error("cursor identity is invalid");
  if (kind === "spaces") {
    const [, , , revision, filter, lastUid] = value;
    if (
      value.length !== 6 || !validRevision(revision) ||
      typeof filter !== "string" || typeof lastUid !== "string" ||
      !validUid(lastUid, "spc")
    ) return new Error("Space page cursor is invalid");
    return { v: 1, k: kind, p: principalUid, r: revision, f: filter, l: lastUid };
  }
  if (kind === "usage") {
    const [, , , revision, sequence, filter, authorization, occurredSeconds,
      occurredNanos, turnUid, revisionCount] = value;
    if (
      value.length !== 11 || !validRevision(revision) ||
      !validSequenceString(sequence) || typeof filter !== "string" ||
      typeof authorization !== "string" ||
      !validSignedIntegerString(occurredSeconds) ||
      typeof occurredNanos !== "number" || !Number.isSafeInteger(occurredNanos) ||
      occurredNanos < 0 || occurredNanos > 999_999_999 ||
      typeof turnUid !== "string" || !validUid(turnUid, "trn") ||
      typeof revisionCount !== "number" ||
      !Number.isSafeInteger(revisionCount) ||
      revisionCount < 1 || revisionCount > 0xffff_ffff
    ) return new Error("Usage page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, r: revision, q: sequence,
      f: filter, a: authorization, t: occurredSeconds, n: occurredNanos,
      l: turnUid, o: revisionCount,
    };
  }
  if (kind === "asks") {
    const [, , , revision, sequenceMap, snapshot, filter, lastKey] = value;
    if (
      value.length !== 8 ||
      !validRevision(revision) ||
      typeof sequenceMap !== "string" ||
      parseAskSequenceMap(sequenceMap) instanceof Error ||
      typeof snapshot !== "string" ||
      typeof filter !== "string" ||
      typeof lastKey !== "string" ||
      !validAskOrderKey(lastKey)
    ) {
      return new Error("Ask page cursor is invalid");
    }
    return {
      v: 1,
      k: kind,
      p: principalUid,
      r: revision,
      q: sequenceMap,
      x: snapshot,
      f: filter,
      l: lastKey,
    };
  }
  const [, , , spaceUid, revision] = value;
  if (
    typeof spaceUid !== "string" || !validUid(spaceUid, "spc") ||
    !validRevision(revision)
  ) return new Error("cursor Space or revision is invalid");
  if (kind === "participants") {
    const [, , , , , filter, lastUid] = value;
    if (
      value.length !== 7 || typeof filter !== "string" ||
      typeof lastUid !== "string" || !validUid(lastUid, "prt")
    ) return new Error("Participant page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid,
      r: revision, f: filter, l: lastUid,
    };
  }
  if (kind === "read-cursors") {
    const [, , , , , filter, lastKey] = value;
    if (
      value.length !== 7 ||
      typeof filter !== "string" ||
      !/^(?:|thr_[0-9a-f]{32})$/.test(filter) ||
      typeof lastKey !== "string" ||
      !/^prt_[0-9a-f]{32}\u0000thr_[0-9a-f]{32}$/.test(lastKey)
    ) return new Error("ReadCursor page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid,
      r: revision, f: filter, l: lastKey,
    };
  }
  const sequence = value[5];
  if (!validSequenceString(sequence)) {
    return new Error("cursor sequence is invalid");
  }
  if (kind === "memory" || kind === "artifacts") {
    const filter = value[6];
    const createdSeconds = value[7];
    const createdNanos = value[8];
    const lastUid = value[9];
    if (
      value.length !== 10 || typeof filter !== "string" ||
      !validSignedIntegerString(createdSeconds) ||
      typeof createdNanos !== "number" || !Number.isSafeInteger(createdNanos) ||
      createdNanos < 0 || createdNanos > 999_999_999 ||
      typeof lastUid !== "string" || !validUid(lastUid, kind === "memory" ? "mem" : "art")
    ) return new Error("Storage page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid, r: revision,
      q: sequence, f: filter, t: createdSeconds, n: createdNanos, l: lastUid,
    } as MemoryPageCursor | ArtifactPageCursor;
  }
  if (kind === "snapshot") {
    if (value.length !== 6) return new Error("snapshot cursor has extra fields");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid,
      r: revision, q: sequence,
    };
  }
  const snapshot = value[6];
  const filter = value[7];
  if (typeof snapshot !== "string" || typeof filter !== "string") {
    return new Error("page cursor binding is invalid");
  }
  if (kind === "threads") {
    const lastUid = value[8];
    if (
      value.length !== 9 || !/^(?:|[1-3](?:,[1-3])*)$/.test(filter) ||
      typeof lastUid !== "string" || !validUid(lastUid, "thr")
    ) return new Error("Thread page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid, r: revision,
      q: sequence, x: snapshot, f: filter, l: lastUid,
    };
  }
  if (kind === "turns") {
    const createdSequence = value[8];
    const ordinal = value[9];
    const lastUid = value[10];
    if (
      value.length !== 11 || !validSequenceString(createdSequence) ||
      typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0 ||
      typeof lastUid !== "string" || !validUid(lastUid, "trn")
    ) return new Error("Turn page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid, r: revision,
      q: sequence, x: snapshot, f: filter, n: createdSequence,
      o: ordinal, l: lastUid,
    };
  }
  if (kind === "dispatches") {
    const createdSequence = value[8];
    const lastUid = value[9];
    if (
      value.length !== 10 || !validSequenceString(createdSequence) ||
      typeof lastUid !== "string" || !validUid(lastUid, "dsp")
    ) return new Error("Dispatch page cursor is invalid");
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid, r: revision,
      q: sequence, x: snapshot, f: filter, n: createdSequence, l: lastUid,
    };
  }
  if (kind === "annotations") {
    const lastKey = value[8];
    if (value.length !== 9 || typeof lastKey !== "string" || lastKey.length === 0) {
      return new Error("Annotation page cursor is invalid");
    }
    return {
      v: 1, k: kind, p: principalUid, s: spaceUid, r: revision,
      q: sequence, x: snapshot, f: filter, l: lastKey,
    };
  }
  return new Error("cursor kind is invalid");
}

export function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function validSequenceString(value: unknown): value is string {
  return typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value) &&
    BigInt(value) <= (1n << 64n) - 1n;
}

export function validSignedIntegerString(value: unknown): value is string {
  return typeof value === "string" && /^-?(?:0|[1-9][0-9]*)$/.test(value) &&
    BigInt(value) >= -62_135_596_800n && BigInt(value) <= 253_402_300_799n;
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

export function validUid(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  if (match === null) return false;
  const tail = match[1]!;
  return tail[12] === "7" && ["8", "9", "a", "b"].includes(tail[16]!);
}
