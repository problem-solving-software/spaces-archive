import {
  create,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import {
  anyUnpack,
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { Frame } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import { FrameSchema } from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import type {
  Request,
  Response as ProtocolResponse,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GoAwaySchema,
  PongSchema,
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  BinaryFrameHeaderSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { StreamDeliveryClass } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  DurableHostConnection,
  RoutedRequest,
} from "./host-router.ts";
import { validUid } from "./host-router.ts";
import { encodeBinaryFrame, parseBinaryFrame } from "./binary-frame.ts";
import {
  encodeProtoJsonFrame,
  spacesProtoJsonRegistry,
} from "./proto-json-frame-codec.ts";

import {
  type RequestDispatcher,
} from "./x-proto-json-transport-group1.ts";
import type {
  HostTextSocket,
  ProtoJsonHostSessionConfiguration,
  TransportTimers,
} from "./proto-json-transport-configuration.ts";
export type { HostTextSocket, ProtoJsonHostSessionConfiguration, TransportTimers } from "./proto-json-transport-configuration.ts";

export const PROTOCOL = "spaces.v1";

export const encoder = new TextEncoder();

export type TransportState =
  | "negotiating"
  | "ready"
  | "draining"
  | "closed";

export const defaultTimers: TransportTimers = {
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface OutboundItem {
  readonly text?: string;
  readonly binary?: Uint8Array;
  readonly byteLength: number;
  readonly stream?: StreamRef;
  readonly sequence?: bigint;
  readonly envelopeByteLength?: number;
  readonly afterSent?: () => void;
}

export interface StreamDeliveryState {
  readonly stream: StreamRef;
  readonly deliveryClass: StreamDeliveryClass;
  readonly maxQueueEvents: number;
  readonly maxQueueBytes: bigint;
  sentSequence: bigint;
  queuedEvents: number;
  queuedEnvelopeBytes: bigint;
  catchingUp: boolean;
}

export interface InflightRequest {
  cancel(): void;
}

export class ProtoJsonHostSession {
  readonly #connection: DurableHostConnection;
  readonly #socket: HostTextSocket;
  readonly #frameUid: () => string;
  readonly #clock: () => Date;
  readonly #timers: TransportTimers;
  readonly #dispatch: RequestDispatcher;
  readonly #maxFrameBytes: number;
  readonly #maxInflightRequests: number;
  readonly #aggregateQueueBytes: number;
  readonly #inboundFrameUids = new Set<string>();
  readonly #outboundFrameUids = new Set<string>();
  readonly #requestUids = new Set<string>();
  readonly #outbound: OutboundItem[] = [];
  readonly #streamStates = new Map<string, StreamDeliveryState>();
  readonly #inflight = new Map<string, InflightRequest>();
  readonly #detachEventSink: () => void;
  readonly #detachTerminationSink: () => void;
  #state: TransportState = "negotiating";
  #queuedBytes = 0;
  #backpressured = false;
  #handshakeTimer: unknown;
  #reconciliationTimer: unknown;
  #closeWhenIdle: { code: number; reason: string } | undefined;
  #failing = false;
  #responseBarriers = 0;
  #subscriptionPumpDeferred = false;

  constructor(configuration: ProtoJsonHostSessionConfiguration) {
    this.#socket = configuration.socket;
    this.#frameUid = configuration.frameUid;
    this.#clock = configuration.clock ?? (() => new Date());
    this.#timers = configuration.timers ?? defaultTimers;
    this.#dispatch = configuration.dispatch ?? ((connection, request, signal) =>
      connection.dispatchRequest(request, signal));
    this.#connection = configuration.connection ?? configuration.router.openConnection(configuration.origin);
    const limits = this.#connection.serverHello().limits;
    if (limits === undefined) throw new TypeError("ServerHello limits are required");
    this.#maxFrameBytes = limits.maxFrameBytes;
    this.#maxInflightRequests = limits.maxInflightRequests;
    this.#aggregateQueueBytes = configuration.aggregateQueueBytes ??
      Math.max(this.#maxFrameBytes * this.#maxInflightRequests * 2, this.#maxFrameBytes);
    if (this.#aggregateQueueBytes < this.#maxFrameBytes) {
      throw new TypeError("aggregate queue limit must fit one legal Frame");
    }
    this.#detachEventSink = this.#connection.attachEventSink((event) => {
      if (this.#responseBarriers > 0) {
        this.#subscriptionPumpDeferred = true;
        return false;
      }
      return this.#acceptEvent(event);
    });
    this.#detachTerminationSink = this.#connection.attachTerminationSink((code, reason) =>
      this.#closeSocket(code, reason));

    const deadline = limits.handshakeDeadline;
    const handshakeMilliseconds = durationMilliseconds(deadline);
    if (handshakeMilliseconds === undefined || handshakeMilliseconds <= 0) {
      throw new TypeError("ServerHello handshake deadline is invalid");
    }
    this.#handshakeTimer = this.#timers.setTimeout(() => {
      if (this.#state === "negotiating") {
        this.#failConnection(
          protocolError(ErrorCode.UNAUTHENTICATED, "handshake deadline expired"),
          4001,
          "handshake deadline expired",
        );
      }
    }, handshakeMilliseconds);
    const reconciliationMilliseconds =
      configuration.reconciliationIntervalMilliseconds ?? 1_000;
    if (!Number.isSafeInteger(reconciliationMilliseconds) || reconciliationMilliseconds < 1) {
      throw new TypeError("reconciliation interval must be a positive integer");
    }
    this.#reconciliationTimer = this.#timers.setInterval(() => {
      if (this.#state === "ready" && !this.#backpressured) {
        this.#connection.pumpSubscriptions();
      }
    }, reconciliationMilliseconds);

    this.#sendFrame({
      case: "serverHello",
      value: this.#connection.serverHello(),
    });
  }

  get state(): TransportState {
    return this.#state;
  }

  receiveText(text: string): void {
    if (this.#state === "closed" || this.#failing) return;
    if (encoder.encode(text).byteLength > this.#maxFrameBytes) {
      this.#protocolViolation("text frame exceeds max_frame_bytes");
      return;
    }
    let frame: Frame;
    try {
      frame = fromJsonString(FrameSchema, text, {
        registry: spacesProtoJsonRegistry,
        ignoreUnknownFields: false,
        recursionLimit: 64,
      });
    } catch {
      this.#protocolViolation("malformed proto-JSON Frame");
      return;
    }
    if (!validUid(frame.frameUid, "frm") || this.#inboundFrameUids.has(frame.frameUid)) {
      this.#failConnection(
        protocolError(ErrorCode.INVALID_ARGUMENT, "frame_uid is invalid or reused"),
        4000,
        "invalid frame uid",
      );
      return;
    }
    this.#inboundFrameUids.add(frame.frameUid);
    if (frame.kind.case === undefined) {
      this.#protocolViolation("Frame kind is required");
      return;
    }
    if (frame.kind.case === "ping") {
      this.#sendFrame({
        case: "pong",
        value: create(PongSchema, { nonce: frame.kind.value.nonce }),
      });
      return;
    }
    if (frame.kind.case === "pong") return;

    if (this.#state === "negotiating") {
      if (frame.kind.case !== "clientHello") {
        this.#sendFrame({
          case: "error",
          value: protocolError(ErrorCode.UNAUTHENTICATED, "session is not ready"),
        });
        return;
      }
      this.#timers.clearTimeout(this.#handshakeTimer);
      const result = this.#connection.acceptClientHello(frame.kind.value);
      if ("welcome" in result) {
        this.#state = "ready";
        this.#sendFrame({ case: "welcome", value: result.welcome });
      } else {
        this.#sendFrame(
          { case: "error", value: result.error },
          () => this.#closeSocket(result.closeCode, "handshake rejected"),
        );
      }
      return;
    }

    if (frame.kind.case !== "request") {
      this.#protocolViolation("Frame kind is not valid from a client in this state");
      return;
    }
    this.#acceptRequest(frame.kind.value);
  }

  receiveBinary(bytes: Uint8Array): void {
    if (this.#state === "closed" || this.#failing) return;
    if (
      this.#state !== "ready" ||
      !this.#connection.capabilityGranted("transport.binary", 1)
    ) {
      this.#protocolViolation("binary transport was not negotiated");
      return;
    }
    let parsed;
    try {
      parsed = parseBinaryFrame(bytes, this.#maxFrameBytes);
    } catch {
      this.#protocolViolation("malformed binary frame");
      return;
    }
    const error = this.#connection.acceptBinaryTransferChunk(
      parsed.header.stream!, parsed.header.seq, parsed.header.contentType, parsed.payload,
    );
    if (error !== undefined) this.#sendFrame({ case: "error", value: error });
  }

  drain(): void {
    if (this.#state === "closed") return;
    this.#backpressured = false;
    this.#flush();
    if (this.#backpressured) return;
    for (const stream of this.#streamStates.values()) stream.catchingUp = false;
    this.#connection.pumpSubscriptions();
    this.#flush();
  }

  beginDrain(reason: string, retryAfter?: MessageShape<typeof DurationSchema>): void {
    if (this.#state === "closed" || this.#state === "draining") return;
    this.#state = "draining";
    const goAway = create(GoAwaySchema, {
      reason,
      drain: true,
      retryAfter,
    });
    this.#sendFrame({ case: "goAway", value: goAway });
  }

  finishDrain(): void {
    if (this.#state !== "draining") return;
    for (const request of [...this.#inflight.values()]) request.cancel();
    this.#closeWhenIdle = { code: 1001, reason: "host draining" };
    this.#flush();
  }

  socketClosed(): void {
    this.#dispose();
  }

  reconcile(): void {
    if (this.#state === "ready" && !this.#backpressured) {
      this.#connection.pumpSubscriptions();
      this.#flush();
    }
  }

  #acceptRequest(request: Request): void {
    if (!validUid(request.requestUid, "req") || this.#requestUids.has(request.requestUid)) {
      this.#sendResponse(errorResponse(
        request.requestUid,
        protocolError(ErrorCode.INVALID_ARGUMENT, "request_uid is invalid or reused"),
      ));
      return;
    }
    this.#requestUids.add(request.requestUid);
    if (this.#state === "draining") {
      this.#sendResponse(errorResponse(
        request.requestUid,
        protocolError(
          ErrorCode.UNAVAILABLE,
          "Host is draining",
          true,
          create(DurationSchema, { seconds: 1n }),
        ),
      ));
      return;
    }
    if (this.#inflight.size >= this.#maxInflightRequests) {
      this.#sendResponse(errorResponse(
        request.requestUid,
        protocolError(ErrorCode.RESOURCE_EXHAUSTED, "request capacity is exhausted", true),
      ));
      return;
    }
    const deadlineMilliseconds = durationMilliseconds(request.deadline);
    if (request.deadline !== undefined && deadlineMilliseconds === undefined) {
      this.#sendResponse(errorResponse(
        request.requestUid,
        protocolError(ErrorCode.INVALID_ARGUMENT, "deadline is invalid"),
      ));
      return;
    }
    if (deadlineMilliseconds !== undefined && deadlineMilliseconds <= 0) {
      this.#sendResponse(errorResponse(
        request.requestUid,
        protocolError(ErrorCode.DEADLINE_EXCEEDED, "request deadline expired"),
      ));
      return;
    }

    const controller = new AbortController();
    let completed = false;
    let deadlineTimer: LongTimeout | undefined;
    const complete = (response: ProtocolResponse, routed?: RoutedRequest) => {
      if (completed || this.#state === "closed") return;
      completed = true;
      deadlineTimer?.cancel();
      this.#inflight.delete(request.requestUid);
      if (routed?.unsubscribedStreams !== undefined) {
        for (const stream of routed.unsubscribedStreams) this.#purgeStream(stream);
      }
      this.#prepareAcceptedSubscriptions(routed);
      this.#sendResponse(response, () => {
        this.#releaseResponseBarrier();
        routed?.afterResponse?.();
        for (const event of routed?.events ?? []) this.#acceptEvent(event);
      });
    };
    const cancel = () => {
      controller.abort();
      complete(errorResponse(
        request.requestUid,
        protocolError(ErrorCode.CANCELLED, "request cancelled"),
      ));
    };
    this.#responseBarriers += 1;
    this.#inflight.set(request.requestUid, { cancel });
    if (deadlineMilliseconds !== undefined) {
      deadlineTimer = scheduleLongTimeout(this.#timers, deadlineMilliseconds, () => {
        controller.abort();
        complete(errorResponse(
          request.requestUid,
          protocolError(ErrorCode.DEADLINE_EXCEEDED, "request deadline expired"),
        ));
      });
    }
    Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) return undefined;
        return this.#dispatch(this.#connection, request, controller.signal);
      })
      .then((routed) => {
        if (routed !== undefined) complete(routed.response, routed);
      })
      .catch(() => {
        complete(errorResponse(
          request.requestUid,
          protocolError(ErrorCode.INTERNAL, "request dispatcher failed"),
        ));
      });
  }

  #releaseResponseBarrier(): void {
    if (this.#responseBarriers === 0) return;
    this.#responseBarriers -= 1;
    if (this.#responseBarriers === 0 && this.#subscriptionPumpDeferred) {
      this.#subscriptionPumpDeferred = false;
      this.#connection.pumpSubscriptions();
    }
  }

  #prepareAcceptedSubscriptions(routed: RoutedRequest | undefined): void {
    const response = routed?.response;
    if (response?.result.case !== "payload") return;
    const subscribe = anyUnpack(response.result.value, SubscribeResponseSchema);
    if (subscribe === undefined) return;
    for (const acknowledgement of subscribe.streams) {
      if (!acknowledgement.accepted || acknowledgement.stream === undefined) continue;
      const capability = this.#connection.streamCapability(acknowledgement.stream.kind);
      const nextSequence = this.#connection.subscriptionNextSequence(
        acknowledgement.stream,
      );
      if (capability === undefined || nextSequence === undefined) continue;
      if (
        capability.deliveryClass === StreamDeliveryClass.SNAPSHOT &&
        capability.maxQueueEvents !== 1
      ) {
        this.#protocolViolation(
          "snapshot stream capability must configure max_queue_events = 1",
        );
        return;
      }
      this.#streamStates.set(streamKey(acknowledgement.stream), {
        stream: acknowledgement.stream,
        deliveryClass: capability.deliveryClass,
        maxQueueEvents: capability.maxQueueEvents,
        maxQueueBytes: capability.maxQueueBytes,
        sentSequence: nextSequence - 1n,
        queuedEvents: 0,
        queuedEnvelopeBytes: 0n,
        catchingUp: false,
      });
    }
  }

  #acceptEvent(event: EventEnvelope): boolean {
    const stream = event.stream;
    if (stream === undefined) {
      this.#protocolViolation("Host produced an event without a stream");
      return false;
    }
    const state = this.#streamStates.get(streamKey(stream));
    if (state === undefined || state.catchingUp) return false;
    const nextQueuedSequence = this.#queuedStreamSequence(state.stream);
    const latestSequence = nextQueuedSequence ?? state.sentSequence;
    const sequenceIsValid = state.deliveryClass === StreamDeliveryClass.SNAPSHOT
      ? event.seq > latestSequence
      : event.seq === latestSequence + 1n;
    if (!sequenceIsValid) {
      this.#protocolViolation("Host produced an out-of-order stream event");
      return false;
    }
    if (
      event.event.case === "transfer" &&
      this.#connection.capabilityGranted("transport.binary", 1)
    ) {
      const binary = encodeBinaryFrame(create(BinaryFrameHeaderSchema, {
        stream, seq: event.seq, contentType: "application/octet-stream",
      }), event.event.value.data, this.#maxFrameBytes);
      return this.#acceptStreamItem(state, {
        binary, byteLength: binary.byteLength, stream, sequence: event.seq,
        envelopeByteLength: binary.byteLength,
      });
    }
    const envelopeByteLength = encoder.encode(toJsonString(
      EventEnvelopeSchema,
      event,
      { registry: spacesProtoJsonRegistry },
    )).byteLength;
    const frame = this.#makeFrame({ case: "streamEvent", value: event });
    const text = encodeFrame(frame);
    const byteLength = encoder.encode(text).byteLength;
    if (byteLength > this.#maxFrameBytes) {
      this.#protocolViolation("Host produced an oversized stream event");
      return false;
    }

    const item: OutboundItem = {
      text,
      byteLength,
      stream: state.stream,
      sequence: event.seq,
      envelopeByteLength,
      ...(event.event.case === "end" ? { afterSent: () => this.#streamStates.delete(streamKey(state.stream)) } : {}),
    };

    return this.#acceptStreamItem(state, item);
  }

  #acceptStreamItem(
    state: StreamDeliveryState,
    item: OutboundItem,
  ): boolean {

    if (
      state.deliveryClass === StreamDeliveryClass.SNAPSHOT &&
      state.queuedEvents === 1
    ) {
      return this.#replaceQueuedSnapshot(state, item);
    }

    if (
      state.queuedEvents + 1 > state.maxQueueEvents ||
      state.queuedEnvelopeBytes + BigInt(item.envelopeByteLength ?? 0) > state.maxQueueBytes
    ) {
      this.#purgeQueuedEvents(state.stream);
      state.catchingUp = true;
      this.#connection.rewindSubscription(state.stream, state.sentSequence + 1n);
      return false;
    }
    return this.#enqueue(item);
  }

  #queuedStreamSequence(stream: StreamRef): bigint | undefined {
    const key = streamKey(stream);
    for (let index = this.#outbound.length - 1; index >= 0; index -= 1) {
      const item = this.#outbound[index]!;
      if (item.stream !== undefined && streamKey(item.stream) === key) {
        return item.sequence;
      }
    }
    return undefined;
  }

  #replaceQueuedSnapshot(
    state: StreamDeliveryState,
    replacement: OutboundItem,
  ): boolean {
    const key = streamKey(state.stream);
    const index = this.#outbound.findIndex((item) =>
      item.stream !== undefined && streamKey(item.stream) === key
    );
    if (index < 0) {
      this.#protocolViolation("snapshot stream queue state is inconsistent");
      return false;
    }
    const previous = this.#outbound[index]!;
    const nextQueuedBytes = this.#queuedBytes - previous.byteLength + replacement.byteLength;
    if (
      !this.#failing && (
        nextQueuedBytes > this.#aggregateQueueBytes ||
        this.#socket.getBufferedAmount() > this.#aggregateQueueBytes
      )
    ) {
      this.#failConnection(
        protocolError(ErrorCode.SLOW_CONSUMER, "session send queue is exhausted", true),
        4009,
        "slow consumer",
      );
      return false;
    }
    this.#outbound[index] = replacement;
    this.#queuedBytes = nextQueuedBytes;
    state.queuedEnvelopeBytes = BigInt(replacement.envelopeByteLength ?? 0);
    return true;
  }

  #sendResponse(response: ProtocolResponse, afterSent?: () => void): void {
    this.#sendFrame({ case: "response", value: response }, afterSent);
  }

  #sendFrame(kind: Frame["kind"], afterSent?: () => void): void {
    const frame = this.#makeFrame(kind);
    const text = encodeFrame(frame);
    const byteLength = encoder.encode(text).byteLength;
    if (byteLength > this.#maxFrameBytes) {
      this.#closeSocket(4000, "outbound frame exceeds max_frame_bytes");
      return;
    }
    this.#enqueue({
      text,
      byteLength,
      ...(afterSent === undefined ? {} : { afterSent }),
    });
  }

  #makeFrame(kind: Frame["kind"]): Frame {
    const frameUid = this.#frameUid();
    if (!validUid(frameUid, "frm") || this.#outboundFrameUids.has(frameUid)) {
      throw new TypeError("Host frame uid generator returned an invalid or reused uid");
    }
    this.#outboundFrameUids.add(frameUid);
    return create(FrameSchema, {
      frameUid,
      sentAt: timestamp(this.#clock()),
      kind,
    });
  }

  #enqueue(item: OutboundItem): boolean {
    if (this.#state === "closed") return false;
    if (
      !this.#failing && (
        this.#queuedBytes + item.byteLength > this.#aggregateQueueBytes ||
        this.#socket.getBufferedAmount() > this.#aggregateQueueBytes
      )
    ) {
      this.#failConnection(
        protocolError(ErrorCode.SLOW_CONSUMER, "session send queue is exhausted", true),
        4009,
        "slow consumer",
      );
      return false;
    }
    if (!this.#backpressured && this.#outbound.length === 0) {
      const status = item.binary === undefined
        ? this.#socket.sendText(item.text!)
        : this.#socket.sendBinary(item.binary);
      if (status === 0) {
        this.#dispose();
        return false;
      }
      if (status === -1) this.#backpressured = true;
      this.#markSent(item);
      return true;
    }
    this.#outbound.push(item);
    this.#queuedBytes += item.byteLength;
    if (item.stream !== undefined) {
      const state = this.#streamStates.get(streamKey(item.stream));
      if (state !== undefined) {
        state.queuedEvents += 1;
        state.queuedEnvelopeBytes += BigInt(item.envelopeByteLength ?? 0);
      }
    }
    return true;
  }

  #flush(): void {
    if (this.#backpressured || this.#state === "closed") return;
    while (this.#outbound.length > 0) {
      const item = this.#outbound.shift()!;
      this.#queuedBytes -= item.byteLength;
      if (item.stream !== undefined) {
        const state = this.#streamStates.get(streamKey(item.stream));
        if (state !== undefined) {
          state.queuedEvents -= 1;
          state.queuedEnvelopeBytes -= BigInt(item.envelopeByteLength ?? 0);
        }
      }
      const status = item.binary === undefined
        ? this.#socket.sendText(item.text!)
        : this.#socket.sendBinary(item.binary);
      if (status === 0) {
        this.#dispose();
        return;
      }
      if (status === -1) this.#backpressured = true;
      this.#markSent(item);
      if (status === -1) {
        return;
      }
    }
    if (this.#closeWhenIdle !== undefined) {
      const close = this.#closeWhenIdle;
      this.#closeWhenIdle = undefined;
      this.#closeSocket(close.code, close.reason);
    }
  }

  #markSent(item: OutboundItem): void {
    if (item.stream !== undefined && item.sequence !== undefined) {
      const state = this.#streamStates.get(streamKey(item.stream));
      if (state !== undefined) state.sentSequence = item.sequence;
    }
    item.afterSent?.();
  }

  #purgeStream(stream: StreamRef): void {
    this.#purgeQueuedEvents(stream);
    this.#streamStates.delete(streamKey(stream));
  }

  #purgeQueuedEvents(stream: StreamRef): void {
    const key = streamKey(stream);
    for (let index = this.#outbound.length - 1; index >= 0; index -= 1) {
      const item = this.#outbound[index]!;
      if (item.stream === undefined || streamKey(item.stream) !== key) continue;
      this.#outbound.splice(index, 1);
      this.#queuedBytes -= item.byteLength;
    }
    const state = this.#streamStates.get(key);
    if (state !== undefined) {
      state.queuedEvents = 0;
      state.queuedEnvelopeBytes = 0n;
    }
  }

  #protocolViolation(message: string): void {
    this.#failConnection(
      protocolError(ErrorCode.INVALID_ARGUMENT, message),
      4000,
      "protocol violation",
    );
  }

  #failConnection(
    error: ProtocolError,
    closeCode: number,
    reason: string,
  ): void {
    if (this.#state === "closed") return;
    this.#failing = true;
    // The terminal Error replaces all application traffic. Attempt it immediately even if the
    // previous application send reported pressure; Bun's -1 still means this Error was accepted.
    this.#backpressured = false;
    this.#outbound.length = 0;
    this.#queuedBytes = 0;
    for (const stream of this.#streamStates.values()) {
      stream.queuedEvents = 0;
      stream.queuedEnvelopeBytes = 0n;
    }
    this.#sendFrame({ case: "error", value: error }, () =>
      this.#closeSocket(closeCode, reason));
  }

  #closeSocket(code: number, reason: string): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#socket.close(code, reason);
    this.#dispose();
  }

  #dispose(): void {
    if (this.#state !== "closed") this.#state = "closed";
    this.#timers.clearTimeout(this.#handshakeTimer);
    this.#timers.clearInterval(this.#reconciliationTimer);
    for (const request of this.#inflight.values()) request.cancel();
    this.#inflight.clear();
    this.#detachEventSink();
    this.#detachTerminationSink();
    this.#connection.close();
    this.#outbound.length = 0;
    this.#streamStates.clear();
    this.#queuedBytes = 0;
  }
}

export function encodeFrame(frame: Frame): string {
  return encodeProtoJsonFrame(frame);
}

export function errorResponse(requestUid: string, error: ProtocolError): ProtocolResponse {
  return create(ResponseSchema, {
    requestUid,
    result: { case: "error", value: error },
  });
}

export function protocolError(
  code: ErrorCode,
  message: string,
  retryable = false,
  retryAfter?: MessageShape<typeof DurationSchema>,
): ProtocolError {
  return create(ErrorSchema, { code, message, retryable, retryAfter });
}

export function durationMilliseconds(
  duration: MessageShape<typeof DurationSchema> | undefined,
): number | undefined {
  if (duration === undefined) return undefined;
  if (
    duration.seconds < 0n || duration.seconds > 315_576_000_000n ||
    duration.nanos < 0 || duration.nanos > 999_999_999
  ) {
    return undefined;
  }
  const milliseconds = Number(duration.seconds) * 1_000 + duration.nanos / 1_000_000;
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

export interface LongTimeout {
  cancel(): void;
}

export const MAX_TIMER_MILLISECONDS = 2_147_483_647;

export function scheduleLongTimeout(
  timers: TransportTimers,
  milliseconds: number,
  callback: () => void,
): LongTimeout {
  let remaining = milliseconds;
  let handle: unknown;
  let cancelled = false;
  const schedule = () => {
    const delay = Math.min(remaining, MAX_TIMER_MILLISECONDS);
    remaining -= delay;
    handle = timers.setTimeout(() => {
      if (cancelled) return;
      if (remaining > 0) schedule();
      else callback();
    }, delay);
  };
  schedule();
  return {
    cancel() {
      cancelled = true;
      timers.clearTimeout(handle);
    },
  };
}

export function timestamp(date: Date): MessageShape<typeof TimestampSchema> {
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) throw new TypeError("clock returned invalid time");
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function streamKey(stream: StreamRef): string {
  return `${stream.kind}:${stream.scopeUid}`;
}
