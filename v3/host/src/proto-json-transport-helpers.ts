import {
  expect,
} from "bun:test";
import {
  createHash,
  sign,
} from "node:crypto";

import {
  clone,
  create,
  createRegistry,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AttentionProjectionSchema,
  AttentionSnapshotSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  ContentPartSchema,
  DispatchSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnPartAddedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Frame,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  LimitsSchema,
  RequestSchema,
  ResponseSchema,
  ServerHelloSchema,
  WelcomeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeAck_StreamAckSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnProgressSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ReportAgentTurnProgressRequestSchema,
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import type {
  HostTextSocket,
  RequestDispatcher,
  TransportTimers,
} from "./proto-json-transport.ts";
import {
  ProtoJsonHostSession,
} from "./proto-json-transport.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  type HostWorkerDeadlineScheduler,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";

export const registry = createRegistry(...spacesV1FileDescriptors);

export class MemorySocket implements HostTextSocket {
  readonly texts: string[] = [];
  readonly binaries: Uint8Array[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  readonly statuses: number[] = [];
  readonly #statuses: number[] = [];
  bufferedAmount = 0;

  nextStatus(status: number): void {
    this.#statuses.push(status);
  }

  sendText(text: string): number {
    const status = this.#statuses.shift() ?? Buffer.byteLength(text);
    this.statuses.push(status);
    if (status !== 0) this.texts.push(text);
    return status;
  }

  sendBinary(bytes: Uint8Array): number {
    const status = this.#statuses.shift() ?? bytes.byteLength;
    this.statuses.push(status);
    if (status !== 0) this.binaries.push(new Uint8Array(bytes));
    return status;
  }

  getBufferedAmount(): number {
    return this.bufferedAmount;
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
  }

  frames(): Frame[] {
    return this.texts.map((text) => fromJsonString(FrameSchema, text, { registry }));
  }
}

export class ManualTimers implements TransportTimers {
  readonly #timeouts = new Map<number, () => void>();
  #next = 1;

  setTimeout(callback: () => void, _milliseconds: number): unknown {
    const handle = this.#next++;
    this.#timeouts.set(handle, callback);
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.#timeouts.delete(Number(handle));
  }

  setInterval(_callback: () => void, _milliseconds: number): unknown {
    return this.#next++;
  }

  clearInterval(_handle: unknown): void {}

  fireTimeout(): void {
    const entry = this.#timeouts.entries().next().value as
      | [number, () => void]
      | undefined;
    if (entry === undefined) throw new Error("no timeout is armed");
    this.#timeouts.delete(entry[0]);
    entry[1]();
  }
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export class RunningCancellationRelay implements WorkerRelay {
  readonly running: Promise<void>;
  readonly interrupting: Promise<void>;
  interruptions = 0;
  forcedCleanups = 0;
  #running = deferred<void>();
  #interrupting = deferred<void>();
  #interruptResponse = deferred<Uint8Array>();
  #blockedAdvance = deferred<Uint8Array>();
  #lease: ExecutionLease | undefined;
  #generation = 0n;
  #advanceCount = 0;

  constructor(private readonly holdInterruption = false) {
    this.running = this.#running.promise;
    this.interrupting = this.#interrupting.promise;
  }

  install(lease: ExecutionLease): void {
    this.#lease = lease;
  }

  start(generation: bigint): Uint8Array {
    const lease = this.#requiredLease();
    this.#generation = generation;
    return canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "consume",
          value: create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            workerRef: lease.workerRef,
            nonce: lease.nonce,
            hostSignature: lease.hostSignature,
          }),
        },
      }),
    );
  }

  advance(generation: bigint): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    this.#advanceCount += 1;
    if (this.#advanceCount === 1) {
      const lease = this.#requiredLease();
      return canonicalProtoBytes(
        WorkerLeaseExchangeRequestSchema,
        create(WorkerLeaseExchangeRequestSchema, {
          request: {
            case: "reportProgress",
            value: create(ReportAgentTurnProgressRequestSchema, {
              executionLeaseUid: lease.executionLeaseUid,
              progressSeq: 1n,
              progress: create(AgentTurnProgressSchema, {
                progress: {
                  case: "partAdded",
                  value: create(TurnPartAddedSchema, {
                    turnUid: lease.turnUid!,
                    partIndex: 0,
                    part: create(ContentPartSchema, {
                      part: {
                        case: "text",
                        value: create(TextPartSchema, {
                          text: "retained prefix",
                        }),
                      },
                    }),
                  }),
                },
              }),
            }),
          },
        }),
      );
    }
    this.#running.resolve(undefined);
    return this.#blockedAdvance.promise;
  }

  interrupt(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    this.interruptions += 1;
    const acknowledgement = canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "acknowledgeInterruption",
          value: create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
            executionLeaseUid: this.#requiredLease().executionLeaseUid,
            interruptionSha256: sha256(body),
            idempotencyKey: "transport-running-cancel",
            cleanupDisposition:
              ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
          }),
        },
      }),
    );
    this.#interrupting.resolve(undefined);
    if (this.holdInterruption) return this.#interruptResponse.promise;
    return acknowledgement;
  }

  finish(generation: bigint): Uint8Array {
    this.#requireGeneration(generation);
    return new Uint8Array();
  }

  abort(generation: bigint): Uint8Array {
    this.#requireGeneration(generation);
    return new Uint8Array();
  }

  forceCleanup(): never {
    this.forcedCleanups += 1;
    throw new Error("graceful running cancellation must not force cleanup");
  }

  releaseInterruption(acknowledgement: Uint8Array): void {
    this.#interruptResponse.resolve(acknowledgement);
  }

  #requiredLease(): ExecutionLease {
    if (this.#lease === undefined) throw new Error("relay lease is not installed");
    return this.#lease;
  }

  #requireGeneration(generation: bigint): void {
    if (generation !== this.#generation) throw new Error("relay generation mismatch");
  }
}

export class ManualWorkerDeadlineScheduler implements HostWorkerDeadlineScheduler {
  #now: Date;
  readonly #waiters = new Set<{
    readonly deadline: number;
    readonly resolve: () => void;
    readonly signal: AbortSignal;
    abort: () => void;
  }>();

  constructor(now: Date) {
    this.#now = new Date(now);
  }

  now(): Date {
    return new Date(this.#now);
  }

  waitUntil(deadline: Date, signal: AbortSignal): Promise<void> {
    if (deadline.getTime() <= this.#now.getTime()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        deadline: deadline.getTime(),
        resolve,
        signal,
        abort: (): void => {},
      };
      waiter.abort = () => {
        this.#waiters.delete(waiter);
        reject(new Error("deadline cancelled"));
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
      this.#waiters.add(waiter);
    });
  }

  advanceTo(now: Date): void {
    this.#now = new Date(now);
    for (const waiter of [...this.#waiters]) {
      if (waiter.deadline > this.#now.getTime()) continue;
      this.#waiters.delete(waiter);
      waiter.signal.removeEventListener("abort", waiter.abort);
      waiter.resolve();
    }
  }
}

export class RecoveryCancellationRelay implements WorkerRelay {
  readonly attempts: Array<{ generation: bigint; digest: Uint8Array }> = [];

  start(): never { throw new Error("recovery must not start a Worker"); }
  advance(): never { throw new Error("recovery must not advance a Worker"); }
  interrupt(): never { throw new Error("recovery must not interrupt a Worker"); }
  finish(): never { throw new Error("recovery must not finish a Worker"); }
  abort(): never { throw new Error("recovery must not abort a Worker"); }

  async forceCleanup(generation: bigint, digest: Uint8Array) {
    this.attempts.push({ generation, digest: new Uint8Array(digest) });
    return {
      generation,
      interruptionSha256: new Uint8Array(digest),
      processGroupReaped: true as const,
    };
  }
}

export class SnapshotTestConnection {
  readonly stream = create(StreamRefSchema, {
    kind: StreamKind.ATTENTION,
    scopeUid: transportTestUid("host", 3),
  });
  readonly capability: MessageShape<typeof StreamCapabilitySchema>;
  readonly #hello: MessageShape<typeof ServerHelloSchema>;
  #eventSink: ((event: EventEnvelope) => boolean) | undefined;

  constructor(maxQueueEvents = 1) {
    this.capability = create(StreamCapabilitySchema, {
      kind: StreamKind.ATTENTION,
      deliveryClass: StreamDeliveryClass.SNAPSHOT,
      retentionFloor: create(StreamRetentionFloorSchema, {
        mode: StreamRetentionMode.CURRENT_SNAPSHOT,
      }),
      maxQueueEvents,
      maxQueueBytes: 1_048_576n,
    });
    this.#hello = create(ServerHelloSchema, {
      hostUid: this.stream.scopeUid,
      hostDisplayName: "Snapshot transport test",
      minRevision: 1,
      maxRevision: 1,
      capabilities: [create(CapabilitySchema, {
        name: "core.attention",
        version: 1,
        streams: [this.capability],
      })],
      limits: create(LimitsSchema, {
        maxFrameBytes: 1_048_576,
        handshakeDeadline: create(DurationSchema, { seconds: 10n }),
        maxInflightRequests: 4,
        maxSubscriptions: 4,
      }),
    });
  }

  serverHello() {
    return clone(ServerHelloSchema, this.#hello);
  }

  attachEventSink(sink: (event: EventEnvelope) => boolean): () => void {
    this.#eventSink = sink;
    return () => {
      if (this.#eventSink === sink) this.#eventSink = undefined;
    };
  }

  attachTerminationSink(_sink: (code: 4004, reason: string) => void): () => void {
    return () => {};
  }

  acceptClientHello() {
    return {
      welcome: create(WelcomeSchema, {
        sessionUid: transportTestUid("ses", 1),
        revision: 1,
        grantedCapabilities: [create(CapabilitySchema, {
          name: "core.attention",
          version: 1,
          streams: [this.capability],
        })],
        limits: this.#hello.limits,
      }),
    };
  }

  streamCapability(kind: StreamKind) {
    return kind === StreamKind.ATTENTION
      ? clone(StreamCapabilitySchema, this.capability)
      : undefined;
  }

  subscriptionNextSequence(stream: MessageShape<typeof StreamRefSchema>) {
    return stream.kind === StreamKind.ATTENTION ? 5n : undefined;
  }

  pumpSubscriptions(): void {}

  rewindSubscription(): void {
    throw new Error("snapshot delivery must not rewind or synthesize a gap");
  }

  close(): void {
    this.#eventSink = undefined;
  }

  emit(event: EventEnvelope): boolean {
    return this.#eventSink?.(event) ?? false;
  }
}

export function frameUid(value: number): string {
  return transportTestUid("frm", value);
}

export function requestUid(value: number): string {
  return transportTestUid("req", value);
}

export function encodeFrame(frame: Frame): string {
  return toJsonString(FrameSchema, frame, { registry });
}

export function inboundFrame(value: number, kind: Frame["kind"]): string {
  return encodeFrame(create(FrameSchema, {
    frameUid: frameUid(value),
    sentAt: transportTestTimestamp(BigInt(value)),
    kind,
  }));
}

export function sessionHarness(
  options: Parameters<typeof createTransportTestFixture>[0] = {},
  dispatch?: RequestDispatcher,
  timers?: TransportTimers,
) {
  const fixture = createTransportTestFixture(options);
  const socket = new MemorySocket();
  let outbound = 1_000;
  const session = new ProtoJsonHostSession({
    router: fixture.router,
    origin: "loopback",
    socket,
    frameUid: () => frameUid(outbound++),
    clock: () => TRANSPORT_TEST_DATE,
    reconciliationIntervalMilliseconds: 60_000,
    ...(dispatch === undefined ? {} : { dispatch }),
    ...(timers === undefined ? {} : { timers }),
  });
  return {
    fixture,
    socket,
    session,
    cleanup() {
      session.socketClosed();
      fixture.cleanup();
    },
  };
}

export function snapshotSessionHarness(maxQueueEvents = 1) {
  const connection = new SnapshotTestConnection(maxQueueEvents);
  const socket = new MemorySocket();
  let outbound = 8_000;
  const subscribeResponse = create(SubscribeResponseSchema, {
    streams: [create(SubscribeAck_StreamAckSchema, {
      stream: connection.stream,
      accepted: true,
      lastSeq: 5n,
      retentionFloorSeq: 5n,
    })],
  });
  const initial = attentionEnvelope(connection.stream, 5n, 5);
  const dispatch: RequestDispatcher = (_connection, request) => ({
    response: create(ResponseSchema, {
      requestUid: request.requestUid,
      result: { case: "payload", value: anyPack(SubscribeResponseSchema, subscribeResponse) },
    }),
    events: [initial],
  });
  const router = {
    openConnection: () => connection,
  } as unknown as DurableHostRouter;
  const session = new ProtoJsonHostSession({
    router,
    origin: "loopback",
    socket,
    frameUid: () => frameUid(outbound++),
    clock: () => TRANSPORT_TEST_DATE,
    dispatch,
    reconciliationIntervalMilliseconds: 60_000,
  });
  return { connection, session, socket };
}

export function authenticateSnapshotHarness(
  harness: ReturnType<typeof snapshotSessionHarness>,
): void {
  harness.session.receiveText(inboundFrame(1, {
    case: "clientHello",
    value: create(ClientHelloSchema, {
      revision: 1,
      client: create(ClientInfoSchema, {
        clientType: "spaces-cli",
        clientVersion: "snapshot-test",
      }),
    }),
  }));
  expect(harness.socket.frames().at(-1)?.kind.case).toBe("welcome");
}

export function subscribeSnapshotHarness(
  harness: ReturnType<typeof snapshotSessionHarness>,
): void {
  harness.session.receiveText(inboundFrame(2, {
    case: "request",
    value: create(RequestSchema, {
      requestUid: requestUid(2),
      method: "spaces.v1.StreamControlService.Subscribe",
      payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, { stream: harness.connection.stream })],
      })),
    }),
  }));
}

export function attentionEnvelope(
  stream: MessageShape<typeof StreamRefSchema>,
  sequence: bigint,
  marker: number,
): EventEnvelope {
  return create(EventEnvelopeSchema, {
    stream,
    seq: sequence,
    emittedAt: transportTestTimestamp(sequence),
    event: {
      case: "attention",
      value: create(AttentionSnapshotSchema, {
        projection: create(AttentionProjectionSchema, {
          complete: true,
          omittedThreadCount: marker,
        }),
      }),
    },
  });
}

export function authenticate(
  harness: Pick<ReturnType<typeof sessionHarness>, "fixture" | "session" | "socket">,
  inbound = 1,
): void {
  const first = harness.socket.frames()[0];
  if (first?.kind.case !== "serverHello") throw new Error("ServerHello was not first");
  const hello = signedTransportClientHello(first.kind.value, harness.fixture.privateKey);
  harness.session.receiveText(inboundFrame(inbound, { case: "clientHello", value: hello }));
  expect(harness.socket.frames().at(-1)?.kind.case).toBe("welcome");
}

export function createSpaceRequest(frameNumber: number, requestNumber: number, name = "Alpha") {
  return inboundFrame(frameNumber, {
    case: "request",
    value: create(RequestSchema, {
      requestUid: requestUid(requestNumber),
      method: "spaces.v1.SpaceService.CreateSpace",
      payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
        name,
        idempotencyKey: `create-${name.toLowerCase()}`,
      })),
    }),
  });
}

export function issueRunningCancellationLease(
  fixture: ReturnType<typeof createTransportTestFixture>,
  agent: MessageShape<typeof ParticipantSchema>,
  dispatch: MessageShape<typeof DispatchSchema>,
): ExecutionLease {
  const target = dispatch.targets[0];
  const inputTurn = fixture.repository.findTurnView(dispatch.inputTurnUid)?.turn;
  if (target === undefined || inputTurn === undefined) {
    throw new Error("running cancellation fixture is missing its durable Turns");
  }
  const context = create(MaterializedExecutionContextSchema, {
    inputTurnUid: inputTurn.turnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurn.turnUid,
      participantUid: inputTurn.participantUid,
      spaceUid: inputTurn.spaceUid,
      threadUid: inputTurn.threadUid,
      contentParts: inputTurn.parts.map((part, partIndex) =>
        create(MaterializedContentPartSchema, { partIndex, part })
      ),
    })],
  });
  const clearedManifest = create(ContextManifestSchema, {
    turnUids: [inputTurn.turnUid],
    canonicalSha256: new Uint8Array(),
  });
  const contextManifestSha256 = sha256(
    canonicalProtoBytes(ContextManifestSchema, clearedManifest),
  );
  const manifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: contextManifestSha256,
  });
  const authority = create(ExecutionAuthoritySchema, {
    resources: {
      maximumOutputBytes: 4_096n,
      maximumContextBytes: 4_096n,
    },
  });
  const agentSession = create(AgentSessionSchema, {
    agentSessionUid: transportTestUid("ags", 700),
    agentUid: agent.agentUid!,
    participantUid: agent.participantUid,
    spaceUid: dispatch.spaceUid,
    threadUid: dispatch.threadUid,
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    providerSessionRef: "provider-session.test",
    state: AgentSessionState.READY,
    createdAt: transportTestTimestamp(-1n),
    updatedAt: transportTestTimestamp(-1n),
  });
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: transportTestUid("exl", 701),
    workerRef: transportTestUid("wrk", 702),
    principalUid: agent.principalUid!,
    participantUid: agent.participantUid,
    agentSessionUid: agentSession.agentSessionUid,
    dispatchUid: dispatch.dispatchUid,
    turnUid: target.turnUid,
    executionProfile: ExecutionProfile.NATIVE,
    contextManifestSha256,
    nonce: new Uint8Array(32).fill(0x44),
    issuedAt: transportTestTimestamp(-1n),
    expiresAt: transportTestTimestamp(60n),
    contextManifest: manifest,
    authority,
    authoritySha256: sha256(
      canonicalProtoBytes(ExecutionAuthoritySchema, authority),
    ),
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
  });
  const lease = create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(
      null,
      Buffer.concat([
        Buffer.from(new TextEncoder().encode("spaces.v1/execution-lease\0")),
        Buffer.from(canonicalProtoBytes(ExecutionLeaseSchema, unsigned)),
      ]),
      fixture.privateKey,
    ),
  });
  fixture.repository.issueAgentTurnExecutionLease(lease, agentSession, context);
  return lease;
}

export async function flushTasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Bun.sleep(1);
}

// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  createHash,
  sign,
} from "node:crypto";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  clone,
  create,
  createRegistry,
  fromJsonString,
  toJsonString,
} from "@bufbuild/protobuf";
export type {
  MessageShape,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
export {
  AttentionProjectionSchema,
  AttentionSnapshotSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
export {
  ContentPartSchema,
  DispatchSchema,
  DispatchStatus,
  ExecutionProfile,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
  TurnStatus,
  TurnPartAddedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export type {
  Frame,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  LimitsSchema,
  RequestSchema,
  ResponseSchema,
  ServerHelloSchema,
  WelcomeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeAck_StreamAckSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  spacesV1FileDescriptors,
} from "../../sdk/ts/src/descriptor-registry.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnProgressSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ReportAgentTurnProgressRequestSchema,
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export type {
  HostTextSocket,
  RequestDispatcher,
  TransportTimers,
} from "./proto-json-transport.ts";
export {
  offeredSpacesV1Subprotocol,
  ProtoJsonHostSession,
  spacesV1UpgradeRequiredResponse,
} from "./proto-json-transport.ts";
export {
  createTransportTestFixture,
  signedTransportClientHello,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  DurableHostRouter,
} from "./host-router.ts";
export {
  HostWorkerExecutionCoordinator,
  type HostWorkerDeadlineScheduler,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
export {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
