import { create, fromBinary } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import {
  CreateBridgeRequestSchema,
  BridgeDeliveryResultSchema,
  ReportBridgeDeliveryResultRequestSchema,
  type BridgeDeliveryInvocation,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BoardEventSchema,
  BridgeConfigurationSchema,
  BridgeDestinationSchema,
  BridgeFilterSchema,
  WorkItemCreatedSchema,
  WorkItemSchema,
  type BoardEvent,
  type Bridge,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  EventEnvelopeSchema,
  type EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  BridgeDeliveryCoordinator,
  BridgeGrantDeniedError,
  DurableBridgeService,
  type BridgeActor,
  type BridgeAuthority,
  type BridgeLeaseExecutor,
  type BridgeEventSource,
} from "./bridge-service.ts";
import type { WorkerRelay } from "./host-worker-execution-coordinator.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

export const actor: BridgeActor = {
  principalUid: uid("pri", 1),
  participantUid: uid("prt", 1),
  clientUid: uid("clt", 1),
};
export const execution = {
  principalUid: uid("pri", 2),
  participantUid: uid("prt", 2),
};
export const successorExecution = {
  principalUid: uid("pri", 3),
  participantUid: uid("prt", 3),
};
export const spaceUid = uid("spc", 1);
export const autonomyUid = uid("aut", 1);
export const successorAutonomyUid = uid("aut", 2);
export const sourceRef = create(StreamRefSchema, {
  scopeUid: spaceUid,
  kind: StreamKind.BOARD_EVENTS,
});

export const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

export function createRequest(key: string, name = "release-events") {
  return create(CreateBridgeRequestSchema, {
    idempotencyKey: key,
    bridge: {
      spaceUid,
      name,
      source: sourceRef,
      filter: create(BridgeFilterSchema),
      destination: create(BridgeDestinationSchema, {
        destination: { case: "webhook", value: { httpsUrl: "https://bridge.invalid/events" } },
      }),
      autonomySessionUid: autonomyUid,
    },
  });
}

export function createLedgerSpace(
  repository: DurableSpaceLedgerRepository,
  ledgerSpaceUid: string,
  ownerParticipantUid: string,
  ownerPrincipalUid: string,
  defaultThreadUid: string,
): void {
  const createdAt = new Date("2026-07-22T10:00:00.000Z");
  const creator = create(ParticipantSchema, {
    participantUid: ownerParticipantUid,
    principalUid: ownerPrincipalUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: timestampFromDate(createdAt),
  });
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid: ledgerSpaceUid,
      name: "Bridge lifecycle",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid,
      createdByParticipantUid: ownerParticipantUid,
      createdAt: timestampFromDate(createdAt),
      updatedAt: timestampFromDate(createdAt),
    }),
    creator,
    defaultThread: create(ThreadSchema, {
      threadUid: defaultThreadUid,
      spaceUid: ledgerSpaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: ownerParticipantUid,
      createdAt: timestampFromDate(createdAt),
      updatedAt: timestampFromDate(createdAt),
    }),
    emittedAt: createdAt,
  });
}

export function event(seq: bigint) {
  return create(EventEnvelopeSchema, {
    stream: sourceRef,
    seq,
    emittedAt: timestampFromDate(new Date(Number(seq) * 1000)),
    participantUid: uid("prt", 1),
    event: {
      case: "board",
      value: create(BoardEventSchema, {
        event: {
          case: "workItemCreated",
          value: create(WorkItemCreatedSchema, {
            workItem: create(WorkItemSchema, {
              workItemUid: uid("wrk", Number(seq)),
              spaceUid,
              threadUid: uid("thr", 1),
            }),
          }),
        },
      }),
    },
  });
}

export class Source implements BridgeEventSource {
  readonly events = new Map<bigint, ReturnType<typeof event>>();
  readonly unavailable = new Set<string>();
  readonly principals: string[] = [];
  failNextBoundary = false;
  floor = 1n;
  append(envelope: ReturnType<typeof event>) { this.events.set(envelope.seq, envelope); }
  deliveryClass(stream: typeof sourceRef) {
    return stream.kind === StreamKind.TERMINAL_OUTPUT ? "lossy" as const : "lossless" as const;
  }
  validateAddressable(stream: typeof sourceRef, principalUid: string) {
    this.principals.push(principalUid);
    if (this.unavailable.has(`${stream.kind}:${stream.scopeUid}`)) {
      throw new Error("source is unavailable");
    }
  }
  boundary(_stream: typeof sourceRef, principalUid?: string) {
    if (principalUid !== undefined) this.principals.push(principalUid);
    if (this.failNextBoundary) {
      this.failNextBoundary = false;
      throw new Error("source Space is archived");
    }
    const lastSequence = [...this.events.keys()].sort((a, b) => a < b ? -1 : 1).at(-1) ?? 0n;
    return { lastSequence, retentionFloorSequence: lastSequence === 0n ? 0n : this.floor };
  }
  read(_stream: typeof sourceRef, seq: bigint) { return this.events.get(seq); }
}

export class Authority implements BridgeAuthority {
  readonly allowed = new Set(["read", "write", "sourceRead", "execute", "destinationEffect"]);
  readonly revokedAutonomyUids = new Set<string>();
  readonly authorizations: Array<{ action: string; principalUid: string; participantUid: string }> = [];
  authorize(action: string, context: { actor: BridgeActor }) {
    this.authorizations.push({
      action,
      principalUid: context.actor.principalUid,
      participantUid: context.actor.participantUid,
    });
    if (!this.allowed.has(action)) throw new BridgeGrantDeniedError(action);
  }
  executionIdentity(_actor: BridgeActor, sessionUid: string) {
    return sessionUid === successorAutonomyUid ? successorExecution : execution;
  }
  requireActiveAutonomy(sessionUid: string) {
    if (this.revokedAutonomyUids.has(sessionUid)) {
      throw new BridgeGrantDeniedError("autonomy");
    }
  }
}

export interface BoundBridgeExecutor extends BridgeLeaseExecutor {
  bind(service: DurableBridgeService): void;
}

export class Worker implements BoundBridgeExecutor {
  readonly invocations: BridgeDeliveryInvocation[] = [];
  readonly statuses: number[];
  readonly blocking: boolean;
  aborted = false;
  #service: DurableBridgeService | undefined;
  #startedResolve!: () => void;
  readonly started = new Promise<void>((resolve) => this.#startedResolve = resolve);
  constructor(statuses: number[], blocking = false) {
    this.statuses = statuses;
    this.blocking = blocking;
  }
  bind(service: DurableBridgeService): void { this.#service = service; }
  async executeLease(executionLeaseFrame: Uint8Array, signal: AbortSignal) {
    const lease = fromBinary(ExecutionLeaseSchema, executionLeaseFrame);
    const consumed = this.#service!.consumeExecutionLease({
      $typeName: "spaces.v1.ConsumeExecutionLeaseRequest",
      executionLeaseUid: lease.executionLeaseUid,
      workerRef: lease.workerRef,
      nonce: lease.nonce,
      hostSignature: lease.hostSignature,
    });
    const invocation = consumed.bridgeDeliveryInvocation!;
    this.invocations.push(invocation);
    this.#startedResolve();
    if (this.blocking) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
        this.aborted = true;
        resolve();
      }, { once: true }));
      return;
    }
    const status = this.statuses.shift() ?? 204;
    const result = create(BridgeDeliveryResultSchema, {
      acknowledged: status >= 200 && status <= 299,
      httpStatus: status,
    });
    this.#service!.reportBridgeDeliveryResult(create(
      ReportBridgeDeliveryResultRequestSchema,
      {
        executionLeaseUid: lease.executionLeaseUid,
        bridgeUid: invocation.bridgeUid,
        source: invocation.source,
        seq: invocation.seq,
        result,
        idempotencyKey: `complete:${lease.executionLeaseUid}`,
        resultSha256: createHash("sha256")
          .update(canonicalProtoBytes(BridgeDeliveryResultSchema, result)).digest(),
      },
    ));
  }
}

export class CompletingBridgeRelay implements WorkerRelay {
  starts = 0;
  finishes = 0;
  aborts = 0;
  #lease: ReturnType<typeof fromBinary<typeof ExecutionLeaseSchema>> | undefined;
  constructor(readonly loseTerminalAcknowledgement: boolean) {}
  start(_generation: bigint, body: Uint8Array) {
    this.starts += 1;
    this.#lease = fromBinary(ExecutionLeaseSchema, body);
    return canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "consume",
          value: create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid: this.#lease.executionLeaseUid,
            workerRef: this.#lease.workerRef,
            nonce: this.#lease.nonce,
            hostSignature: this.#lease.hostSignature,
          }),
        },
      }),
    );
  }
  advance(_generation: bigint, body: Uint8Array) {
    const response = fromBinary(WorkerLeaseExchangeResponseSchema, body);
    if (response.response.case !== "consume") throw new Error("expected consume response");
    const invocation = response.response.value.bridgeDeliveryInvocation!;
    const result = create(BridgeDeliveryResultSchema, { acknowledged: true, httpStatus: 204 });
    return canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "reportBridgeDeliveryResult",
          value: create(ReportBridgeDeliveryResultRequestSchema, {
            executionLeaseUid: this.#lease!.executionLeaseUid,
            bridgeUid: invocation.bridgeUid,
            source: invocation.source,
            seq: invocation.seq,
            result,
            idempotencyKey: `complete:${this.#lease!.executionLeaseUid}`,
            resultSha256: createHash("sha256")
              .update(canonicalProtoBytes(BridgeDeliveryResultSchema, result)).digest(),
          }),
        },
      }),
    );
  }
  interrupt(): never { throw new Error("unexpected interrupt"); }
  async finish(_generation: bigint, body: Uint8Array) {
    this.finishes += 1;
    const response = fromBinary(WorkerLeaseExchangeResponseSchema, body);
    if (response.response.case !== "reportBridgeDeliveryResult") {
      throw new Error("expected completion response");
    }
    if (this.loseTerminalAcknowledgement) throw new Error("lost terminal ack");
    return new Uint8Array();
  }
  abort() { this.aborts += 1; return new Uint8Array(); }
}

export function bridgeFixture(options: {
  worker?: BoundBridgeExecutor;
  workerStatuses?: number[];
  blockingWorker?: boolean;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "spaces-bridges-"));
  const path = join(directory, "bridges.sqlite");
  const source = new Source();
  const authority = new Authority();
  const worker = options.worker ?? new Worker(options.workerStatuses ?? [], options.blockingWorker);
  const clock = new TestClock();
  const leaseIssuer = testLeaseIssuer(clock);
  const lifecycle = new LifecycleEvents();
  let service = open();
  function open() {
    return new DurableBridgeService(path, {
      source,
      authority,
      clock: () => clock.now(),
      allocateBridgeUid: (() => {
        let value = 10;
        return () => uid("brg", value++);
      })(),
      cursorKey: new Uint8Array(32).fill(7),
      leaseIssuer,
      lifecycleEvents: lifecycle,
      limits: {
        maxPageSize: 100,
        maxBridgesPerSpace: 32,
        maxFilterValues: 32,
        maxPayloadBytes: 1_048_576,
        maxCommandTimeoutMs: 60_000,
        backoffInitialMs: 100,
        backoffMaxMs: 400,
      },
    });
  }
  const fixture = {
    get service() { return service; },
    source,
    authority,
    worker: worker as Worker,
    clock,
    lifecycle,
    reopen() { service.close(); service = open(); worker.bind(service); },
    coordinator() { return new BridgeDeliveryCoordinator(service, worker, { clock: () => clock.now() }); },
  };
  worker.bind(service);
  cleanup.push(() => service.close());
  return fixture;
}

export function testLeaseIssuer(clock: { now(): Date }) {
  let counter = 1_000;
  return {
    issue(
      invocation: BridgeDeliveryInvocation,
      operationInputSha256: Uint8Array,
      subject: {
        principalUid: string;
        participantUid: string;
        autonomySessionUid: string;
        purpose: ExecutionLeasePurpose;
      },
    ) {
      const now = clock.now();
      const clearedManifest = create(ContextManifestSchema);
      const manifest = create(ContextManifestSchema, {
        canonicalSha256: createHash("sha256")
          .update(canonicalProtoBytes(ContextManifestSchema, clearedManifest)).digest(),
      });
      const authority = create(ExecutionAuthoritySchema);
      return create(ExecutionLeaseSchema, {
        executionLeaseUid: uid("exl", counter++),
        workerRef: "worker_bridge",
        principalUid: subject.principalUid,
        participantUid: subject.participantUid,
        bridgeUid: invocation.bridgeUid,
        autonomySessionUid: subject.autonomySessionUid,
        purpose: subject.purpose,
        nonce: new Uint8Array(32).fill(7),
        hostSignature: new Uint8Array(64).fill(9),
        issuedAt: timestampFromDate(now),
        expiresAt: timestampFromDate(new Date(now.getTime() + 60_000)),
        operationInputSha256,
        contextManifest: manifest,
        contextManifestSha256: manifest.canonicalSha256,
        authority,
        authoritySha256: createHash("sha256")
          .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority)).digest(),
      });
    },
  };
}

export class LifecycleEvents {
  readonly events: EventEnvelope[] = [];
  readonly keys = new Set<string>();
  failNext = false;
  append(
    key: string,
    lifecycleSpaceUid: string,
    board: BoardEvent,
    participantUid: string | undefined,
    emittedAt: Date,
  ) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("simulated Board append interruption");
    }
    if (!this.keys.has(key)) {
      this.keys.add(key);
      this.events.push(create(EventEnvelopeSchema, {
        stream: { scopeUid: lifecycleSpaceUid, kind: StreamKind.BOARD_EVENTS },
        seq: BigInt(this.events.length + 1),
        emittedAt: timestampFromDate(emittedAt),
        participantUid,
        event: { case: "board", value: board },
      }));
    }
  }
}

export function reduceBridgeConfigurations(envelopes: readonly EventEnvelope[]) {
  const bridges = new Map<string, ReturnType<typeof bridgeConfiguration>>();
  for (const envelope of envelopes) {
    const board = envelope.event.case === "board" ? envelope.event.value.event : undefined;
    if (board?.case === "bridgeCreated" || board?.case === "bridgeUpdated") {
      const bridge = board.value.bridge!;
      bridges.set(bridge.bridgeUid, bridge);
    }
  }
  return bridges;
}

export function boardEvent(envelope: EventEnvelope) {
  if (envelope.event.case !== "board") throw new Error("expected Board event");
  return envelope.event.value.event;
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

export function loopbackReceiver(statuses: number[]) {
  const requests: Array<{ body: string; headers: Headers }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      requests.push({ body: await request.text(), headers: new Headers(request.headers) });
      return new Response(undefined, { status: statuses.shift() ?? 204 });
    },
  });
  let service: DurableBridgeService | undefined;
  const worker: BoundBridgeExecutor = {
    bind(value) { service = value; },
    async executeLease(executionLeaseFrame, signal) {
      const lease = fromBinary(ExecutionLeaseSchema, executionLeaseFrame);
      const invocation = service!.consumeExecutionLease({
        $typeName: "spaces.v1.ConsumeExecutionLeaseRequest",
        executionLeaseUid: lease.executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }).bridgeDeliveryInvocation!;
      const response = await fetch(`http://127.0.0.1:${server.port}/events`, {
        method: "POST",
        body: Buffer.from(invocation.canonicalBody),
        headers: invocation.headers,
        redirect: "manual",
        signal,
      });
      const result = create(BridgeDeliveryResultSchema, {
        acknowledged: response.status >= 200 && response.status <= 299,
        httpStatus: response.status,
      });
      service!.reportBridgeDeliveryResult(create(ReportBridgeDeliveryResultRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        bridgeUid: invocation.bridgeUid,
        source: invocation.source,
        seq: invocation.seq,
        result,
        idempotencyKey: `complete:${lease.executionLeaseUid}`,
        resultSha256: createHash("sha256")
          .update(canonicalProtoBytes(BridgeDeliveryResultSchema, result)).digest(),
      }));
    },
  };
  return { requests, worker, stop: () => server.stop(true) };
}

export class TestClock {
  #milliseconds = Date.parse("2026-07-22T10:00:00.000Z");
  now() { return new Date(this.#milliseconds); }
  advance(milliseconds: number) { this.#milliseconds += milliseconds; }
}

export function timestampMillis(value: { seconds: bigint; nanos: number }) {
  return Number(value.seconds) * 1000 + Math.floor(value.nanos / 1_000_000);
}

export function uid(prefix: string, value: number): string {
  return `${prefix}_${value.toString(16).padStart(12, "0")}70008000000000000000`;
}
