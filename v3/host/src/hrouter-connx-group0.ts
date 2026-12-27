import { validatedHostedProviderInventory } from "./hosted-provider-inventory.ts";
import {
  clone,
  create,
} from "@bufbuild/protobuf";

import {
  anyPack,
} from "@bufbuild/protobuf/wkt";

import {
  AnnotationKind,
  GrantDenialSchema,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  BridgeRpcService,
} from "./bridge-rpc-service.ts";
import {
  BridgeTransitionError,
} from "./bridge-service-contracts.ts";

import {
  capabilityKey,
  deriveHostHealthSnapshot,
  encodeCursor,
  invalidPayload,
  lifecycleFailure,
  notFound,
  protocolError,
  routedError,
  routedPayload,
  transferFailure,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  CORE_ATTENTION,
  HostAttentionCoordinator,
  PROFILE_VOICE,
} from "./hrouter-group1.ts";
import type {
  GrantRequest,
} from "./hrouter-group1.ts";
import type {
  AuthenticatedSession,
  DerivedHostHealthSnapshot,
  HostConnectionState,
  HostRouterConfiguration,
  RoutedRequest,
} from "./hrouter-misc.ts";
import type { HostHealthReading } from "./hrouter-group1.ts";
import {
  CORE_CONVERSATION,
} from "./hrouter-misc.ts";

import {
  validUid,
  validUnicodeScalars,
} from "./y-hrh-misc-group0-group0.ts";

import type {
  ContentPart,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GrantLevel as GrantLevelValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  GetSecurityProfileRequestSchema,
  GetSecurityProfileResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CancelPttRequestSchema,
  CancelPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  ReportPresenceRequestSchema,
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
import {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  SubsystemHealthSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  SendChunkRequestSchema,
  SendChunkResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import type {
  Request,
  ServerHello,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  ServerHelloSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamCapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  StreamCapability,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

export interface hcxCtx {
  readonly attention: HostAttentionCoordinator;
  readonly configuration: HostRouterConfiguration;
  readonly hello: ServerHello;
  readonly openedAt: Date;
  get session(): AuthenticatedSession | undefined;
  set session(v: AuthenticatedSession | undefined);
  get state(): HostConnectionState;
  set state(v: HostConnectionState);
  get terminationSink(): ((code: 4004, reason: string) => void) | undefined;
  set terminationSink(v: ((code: 4004, reason: string) => void) | undefined);
}

export function hcxServerHello(
  ctx: hcxCtx,

): ServerHello {
    return clone(ServerHelloSchema, ctx.hello);
  }

export function hcxAttachTerminationSink(
  ctx: hcxCtx,
  sink: (code: 4004, reason: string) => void,
): () => void {
    if (ctx.terminationSink !== undefined) {
      throw new TypeError("a termination sink is already attached");
    }
    ctx.terminationSink = sink;
    return () => {
      if (ctx.terminationSink === sink) ctx.terminationSink = undefined;
    };
  }

export function hcxStreamCapability(
  ctx: hcxCtx,
  kind: StreamKind,
): StreamCapability | undefined {
    if (ctx.session === undefined) return undefined;
    for (const capability of ctx.session.capabilities.values()) {
      const stream = capability.streams.find((candidate) => candidate.kind === kind);
      if (stream !== undefined) return clone(StreamCapabilitySchema, stream);
    }
    return undefined;
  }

export function hcxRequiredBridgeService(
  ctx: hcxCtx,

): BridgeRpcService {
    const service = ctx.configuration.bridgeService;
    if (service === undefined) throw new BridgeTransitionError("runtime_unavailable");
    return service;
  }

export function hcxGetHealth(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest | Promise<RoutedRequest> {
    const input = unpackRequest(request, GetHealthRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const provider = ctx.configuration.healthProvider;
    if (provider === undefined) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "Host health snapshot is unavailable"));
    }
    const unavailable = () => routedError(
      request.requestUid,
      protocolError(ErrorCode.INTERNAL, "Host health snapshot is unavailable"));
    const respond = (readings: readonly HostHealthReading[]): RoutedRequest => {
      let snapshot: DerivedHostHealthSnapshot | Error;
      let inventory: ReturnType<typeof validatedHostedProviderInventory> | undefined;
      try {
        snapshot = deriveHostHealthSnapshot(provider.configuredSubsystems, readings);
        const supplied = provider.hostedProviderInventory?.(readings);
        inventory = supplied === undefined ? undefined : validatedHostedProviderInventory(supplied);
      } catch {
        return unavailable();
      }
      if (snapshot instanceof Error) return unavailable();
      return routedPayload(
        request.requestUid,
        GetHealthResponseSchema,
        create(GetHealthResponseSchema, {
          state: snapshot.state,
          ...(inventory === undefined ? {} : { hostedProviderInventory: inventory }),
          subsystems: snapshot.subsystems.map((reading) => create(SubsystemHealthSchema, reading)),
          checkedAt: timestamp(ctx.configuration.clock?.() ?? new Date()),
        }));
    };
    try {
      const readings = provider.snapshot();
      if (typeof (readings as PromiseLike<readonly HostHealthReading[]>).then === "function") {
        return (readings as Promise<readonly HostHealthReading[]>).then(respond, unavailable);
      }
      return respond(readings as readonly HostHealthReading[]);
    } catch {
      return unavailable();
    }
  }

export function hcxGetSecurityProfile(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetSecurityProfileRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    const profile = ctx.configuration.repository.grantSecurityProfile();
    return routedPayload(
      request.requestUid,
      GetSecurityProfileResponseSchema,
      create(GetSecurityProfileResponseSchema, { profile }));
  }

export function hcxOpenConversationSnapshot(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, OpenConversationSnapshotRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const asOfSeq = ctx.configuration.repository.lastSequence(space.spaceUid);
    const snapshotCursor = encodeCursor(ctx.configuration.cursorKey, {
      v: 1,
      k: "snapshot",
      p: ctx.session!.principal.principalUid,
      s: space.spaceUid,
      r: ctx.session!.revision,
      q: asOfSeq.toString(),
    });
    return routedPayload(
      request.requestUid,
      OpenConversationSnapshotResponseSchema,
      create(OpenConversationSnapshotResponseSchema, { snapshotCursor, asOfSeq }));
  }

export function hcxCancelPtt(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CancelPttRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.callUid, "call") || input.reasonRef.length === 0) {
      return invalidPayload(request.requestUid, "CancelPtt request is invalid");
    }
    const current = ctx.configuration.repository.findVoiceCall(input.callUid);
    if (
      current === undefined ||
      current.principalUid !== ctx.session!.principal.principalUid ||
      current.participantUid !== ctx.session!.participant.participantUid
    ) {
      return notFound(request.requestUid, "VoiceCall");
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      current.route === undefined
        ? { hostWide: true }
        : { spaceUid: current.route.spaceUid },
      PROFILE_VOICE);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const call = ctx.configuration.repository.cancelVoiceCall(
        input.callUid,
        ctx.session!.principal.principalUid,
        input.reasonRef,
        timestamp(ctx.configuration.clock?.() ?? new Date()));
      return routedPayload(
        request.requestUid,
        CancelPttResponseSchema,
        create(CancelPttResponseSchema, { call }));
    } catch (error) {
      if (error instanceof DurableLedgerInvariantError) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, error.message));
      }
      throw error;
    }
  }

export function hcxSetAnnotation(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, SetAnnotationRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.turnUid, "trn")) {
      return invalidPayload(request.requestUid, "turn_uid is invalid");
    }
    if (
      (input.kind === AnnotationKind.PIN && input.reaction !== undefined) ||
      (input.kind === AnnotationKind.REACTION &&
        (input.reaction === undefined ||
          input.reaction.length === 0 ||
          !validUnicodeScalars(input.reaction))) ||
      (input.kind !== AnnotationKind.PIN && input.kind !== AnnotationKind.REACTION)
    ) {
      return invalidPayload(
        request.requestUid,
        "annotation kind and reaction are invalid");
    }
    const turn = ctx.configuration.repository.findTurnView(input.turnUid)?.turn;
    if (turn === undefined) return notFound(request.requestUid, "Turn");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: turn.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (
      ctx.configuration.repository.participantInSpace(
        turn.spaceUid,
        ctx.session!.participant.participantUid) === undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "acting Participant is not admitted to the Space"));
    }
    try {
      const result = ctx.configuration.repository.setAnnotation(
        turn.turnUid,
        input.kind,
        input.active,
        input.reaction,
        ctx.session!.participant.participantUid,
        ctx.configuration.clock?.() ?? new Date());
      return routedPayload(
        request.requestUid,
        SetAnnotationResponseSchema,
        result.response);
    } catch (error) {
      return lifecycleFailure(request.requestUid, error);
    }
  }

export function hcxSetReadCursor(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, SetReadCursorRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      !validUid(input.threadUid, "thr")
    ) {
      return invalidPayload(request.requestUid, "space_uid or thread_uid is invalid");
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: space.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const thread = ctx.configuration.repository.findThread(input.threadUid);
    if (thread === undefined) return notFound(request.requestUid, "Thread");
    if (thread.spaceUid !== space.spaceUid) {
      return invalidPayload(request.requestUid, "thread_uid belongs to another Space");
    }
    if (input.seenSeq > ctx.configuration.repository.lastSequence(space.spaceUid)) {
      return invalidPayload(request.requestUid, "seen_seq exceeds the Space-ledger high-water");
    }
    if (
      ctx.configuration.repository.participantInSpace(
        space.spaceUid,
        ctx.session!.participant.participantUid) === undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "acting Participant is not admitted to the Space"));
    }
    try {
      const result = ctx.configuration.repository.setReadCursor(
        space.spaceUid,
        thread.threadUid,
        ctx.session!.participant.participantUid,
        input.seenSeq,
        ctx.configuration.clock?.() ?? new Date());
      return routedPayload(
        request.requestUid,
        SetReadCursorResponseSchema,
        create(SetReadCursorResponseSchema, { cursor: result.cursor }));
    } catch (error) {
      return lifecycleFailure(request.requestUid, error);
    }
  }

export function hcxReportPresence(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, ReportPresenceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      input.attention !== HumanAttention.ACTIVE &&
      input.attention !== HumanAttention.INACTIVE
    ) return invalidPayload(request.requestUid, "attention is invalid");
    if (
      (input.focusedSpaceUid !== undefined &&
        !validUid(input.focusedSpaceUid, "spc")) ||
      (input.focusedThreadUid !== undefined &&
        !validUid(input.focusedThreadUid, "thr")) ||
      (input.focusedThreadUid !== undefined && input.focusedSpaceUid === undefined)
    ) return invalidPayload(request.requestUid, "focused Space/Thread topology is invalid");
    if (ctx.session!.clientUid === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "ReportPresence requires authenticated Client identity"));
    }
    if (ctx.session!.participant.kind !== ParticipantKind.HUMAN) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "ReportPresence requires a human Participant"));
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      { hostWide: true },
      CORE_ATTENTION);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (input.focusedSpaceUid !== undefined) {
      const space = ctx.configuration.repository.findSpace(input.focusedSpaceUid);
      if (space === undefined) return notFound(request.requestUid, "focused Space");
      if (input.focusedThreadUid !== undefined) {
        const thread = ctx.configuration.repository.findThread(input.focusedThreadUid);
        if (thread === undefined) return notFound(request.requestUid, "focused Thread");
        if (thread.spaceUid !== space.spaceUid) {
          return invalidPayload(
            request.requestUid,
            "focused_thread_uid belongs to another Space");
        }
      }
    }
    ctx.attention.report(
      ctx.session!.participant.participantUid,
      ctx.session!.clientUid,
      input.attention,
      input.focusedSpaceUid,
      input.focusedThreadUid,
      ctx.configuration.clock?.() ?? new Date());
    return routedPayload(
      request.requestUid,
      ReportPresenceResponseSchema,
      create(ReportPresenceResponseSchema));
  }

export function hcxSendChunk(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, SendChunkRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.transferUid, "trf")) return invalidPayload(request.requestUid, "transfer_uid is invalid");
    try {
      const transfer = ctx.configuration.repository.sendTransferChunk(
        input.transferUid, ctx.session!.principal.principalUid, input.chunkIndex,
        input.data, ctx.configuration.clock?.() ?? new Date());
      return routedPayload(request.requestUid, SendChunkResponseSchema,
        create(SendChunkResponseSchema, { transfer }));
    } catch (error) { return transferFailure(request.requestUid, error); }
  }

export function hcxAuthorize(
  ctx: hcxCtx,
  level: GrantLevel,
  scope: GrantRequest["scope"],
  capability = CORE_CONVERSATION,
): ProtocolError | undefined {
    return hcxAuthorizeActor(ctx, 
      level,
      scope,
      capability,
      ctx.session!.principal.principalUid,
      ctx.session!.participant.participantUid);
  }

export function hcxAuthorizeActor(
  ctx: hcxCtx,
  level: GrantLevel,
  scope: GrantRequest["scope"],
  capability: string,
  principalUid: string,
  participantUid: string,
): ProtocolError | undefined {
    const result = ctx.configuration.authorization.authorize({
      principalUid,
      participantUid,
      capability,
      level,
      scope,
    });
    if (result.allowed) return undefined;
    return create(ErrorSchema, {
      code: ErrorCode.PERMISSION_DENIED,
      message: "grant denied",
      retryable: false,
      details: [
        anyPack(
          GrantDenialSchema,
          create(GrantDenialSchema, {
            capability,
            requestedLevel: level,
            decision: result.decision,
            denyCause: result.denyCause,
            askUid: result.askUid,
          })),
      ],
    });
  }

export function hcxPageSize(
  ctx: hcxCtx,
  limit: number,
  capabilityName = CORE_CONVERSATION,
): number | ProtocolError {
    const capability = ctx.session!.capabilities.get(
      capabilityKey(capabilityName, 1))!;
    const maximum = capability.limits.max_page_size;
    if (maximum === undefined || maximum <= 0n) {
      return protocolError(ErrorCode.INTERNAL, "Host page limit is unavailable");
    }
    if (BigInt(limit) > maximum) {
      return protocolError(
        ErrorCode.RESOURCE_EXHAUSTED,
        "limit exceeds max_page_size");
    }
    if (limit > 0) return limit;
    return Number(maximum < 50n ? maximum : 50n);
  }

export function hcxCapabilityLimit(
  ctx: hcxCtx,
  name: string,
  limit: string,
): bigint | Error {
    const capability = ctx.session!.capabilities.get(capabilityKey(name, 1));
    const value = capability?.limits[limit];
    return value === undefined || value <= 0n
      ? new Error(`${name}/1 ${limit} is unavailable`)
      : value;
  }

export function hcxValidateContentParts(
  ctx: hcxCtx,
  parts: readonly ContentPart[],
): ProtocolError | undefined {
    for (const part of parts) {
      switch (part.part.case) {
        case undefined:
          return protocolError(
            ErrorCode.INVALID_ARGUMENT,
            "every ContentPart must select a part kind");
        case "image":
        case "file": {
          const binary = part.part.value;
          if (
            !validUid(binary.artifactUid, "art") ||
            binary.artifactVersion === 0 ||
            binary.mediaType.length === 0 ||
            binary.contentSha256.byteLength !== 32 ||
            binary.sizeBytes === 0n
          ) {
            return protocolError(
              ErrorCode.INVALID_ARGUMENT,
              "artifact-backed ContentPart metadata is invalid");
          }
          return protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "artifact-backed ContentParts are unavailable until durable artifact lookup is integrated");
        }
        case "extension": {
          const extensionUri = part.part.value.extensionUri;
          if (extensionUri.length === 0) {
            return protocolError(
              ErrorCode.INVALID_ARGUMENT,
              "ExtensionPart.extension_uri is empty");
          }
          if (![...ctx.session!.capabilities.values()].some((capability) =>
            capability.name === extensionUri
          )) {
            return protocolError(
              ErrorCode.CAPABILITY_UNAVAILABLE,
              "ExtensionPart capability was not granted");
          }
          break;
        }
        case "toolUse": {
          if (
            part.part.value.toolCallRef.length === 0 ||
            part.part.value.toolName.length === 0
          ) {
            return protocolError(
              ErrorCode.INVALID_ARGUMENT,
              "ToolUsePart requires tool_call_ref and tool_name");
          }
          const nested = hcxValidateContentParts(ctx, 
            part.part.value.resultParts);
          if (nested !== undefined) return nested;
          break;
        }
        default:
          break;
      }
    }
    return undefined;
  }

export function hcxHasCapability(
  ctx: hcxCtx,
  name: string,
  version: number,
): boolean {
    return ctx.session!.capabilities.has(capabilityKey(name, version));
  }

export function hcxHasStreamCapability(
  ctx: hcxCtx,
  kind: StreamKind,
): boolean {
    return [...ctx.session!.capabilities.values()].some((capability) =>
      capability.streams.some((stream) => stream.kind === kind)
    );
  }

export function hcxHandshakeExpired(
  ctx: hcxCtx,

): boolean {
    const deadline = ctx.hello.limits?.handshakeDeadline;
    if (deadline === undefined) return true;
    const durationMilliseconds = Number(deadline.seconds) * 1_000 +
      deadline.nanos / 1_000_000;
    const now = ctx.configuration.clock?.() ?? new Date();
    return durationMilliseconds <= 0 ||
      now.getTime() - ctx.openedAt.getTime() > durationMilliseconds;
  }
