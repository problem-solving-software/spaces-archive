import {
  create,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
  generateKeyPairSync,
} from "node:crypto";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";

import {
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnCompletionSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";

import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  type HostWorkerCompletedResult,
  type HostWorkerDeadlineScheduler,
  type HostWorkerExecutionResult,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";

import {
  signedLease,
} from "./x-host-worker-execution-test-support-group1.ts";

export const NOW = new Date("2026-07-16T06:00:00.000Z");

export const TEST_INSTALLED_CODEX_SEAL = encodeInstalledCodexSeal({
  cdHash: new Uint8Array(20).fill(0x6c),
  device: 101n,
  inode: 102n,
  size: 103n,
  modificationTimeSeconds: 104n,
  modificationTimeNanoseconds: 105n,
});

export const TEST_INSTALLED_CODEX_SEAL_SHA256 = installedCodexSealSha256(
  TEST_INSTALLED_CODEX_SEAL,
);

export const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");

export const keyPair = generateKeyPairSync("ed25519");

export const directories: string[] = [];

export function cleanupCoordinatorTestDirectories(): void {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

export class ConcurrentInterruptRelay implements WorkerRelay {
  readonly waitingForInterrupt: Promise<void>;
  readonly interrupting: Promise<void>;
  readonly finishing: Promise<void>;
  readonly interruptionBodies: Uint8Array[] = [];
  aborts = 0;
  forcedCleanups = 0;
  #generation = 0n;
  #active = false;
  #advance = deferred<Uint8Array>();
  #waiting = deferred<void>();
  #failFirstInterrupt: boolean;
  readonly #releaseLateCompletion: boolean;
  readonly #failFinish: boolean;
  readonly #holdFinish: boolean;
  readonly #holdInterrupt: boolean;
  readonly #changeSecondAcknowledgement: boolean;
  #interruptCount = 0;
  #pendingInterruptFrame?: Uint8Array;
  #interrupting = deferred<void>();
  #finishing = deferred<void>();
  #interruptResponse = deferred<Uint8Array>();
  #finishResponse = deferred<Uint8Array>();

  constructor(
    readonly onInterrupt?: (body: Uint8Array) => void,
    failFirstInterrupt = false,
    releaseLateCompletion = false,
    failFinish = false,
    holdFinish = false,
    holdInterrupt = false,
    changeSecondAcknowledgement = false,
    readonly hostSignature?: Uint8Array,
  ) {
    this.#failFirstInterrupt = failFirstInterrupt;
    this.#releaseLateCompletion = releaseLateCompletion;
    this.#failFinish = failFinish;
    this.#holdFinish = holdFinish;
    this.#holdInterrupt = holdInterrupt;
    this.#changeSecondAcknowledgement = changeSecondAcknowledgement;
    this.waitingForInterrupt = this.#waiting.promise;
    this.interrupting = this.#interrupting.promise;
    this.finishing = this.#finishing.promise;
  }

  start(generation: bigint): Uint8Array {
    this.#generation = generation;
    this.#active = true;
    return exchangeRequest("consume", create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: "exl_one",
      workerRef: "worker_local",
      nonce: new Uint8Array(32).fill(0x44),
      hostSignature: this.hostSignature ?? signedLease().hostSignature,
    }));
  }

  advance(generation: bigint): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    this.#waiting.resolve(undefined);
    return this.#advance.promise;
  }

  interrupt(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    this.#interruptCount += 1;
    const copied = new Uint8Array(body);
    this.interruptionBodies.push(copied);
    this.onInterrupt?.(copied);
    if (this.#failFirstInterrupt) {
      this.#failFirstInterrupt = false;
      throw new Error("test-only control delivery failure");
    }
    if (this.#releaseLateCompletion) {
      this.#advance.resolve(exchangeRequest(
        "complete",
        create(CompleteExecutionLeaseRequestSchema, {
          executionLeaseUid: "exl_one",
        }),
      ));
    }
    const acknowledgement = canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "acknowledgeInterruption",
          value: create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
            executionLeaseUid: "exl_one",
            interruptionSha256: sha256(copied),
            idempotencyKey: this.#changeSecondAcknowledgement && this.#interruptCount === 2
              ? "interrupt-ack-changed"
              : "interrupt-ack-coordinator",
            cleanupDisposition:
              ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
          }),
        },
      }),
    );
    if (this.#holdInterrupt && this.#interruptCount === 1) {
      this.#pendingInterruptFrame = acknowledgement;
      this.#interrupting.resolve(undefined);
      return this.#interruptResponse.promise;
    }
    return acknowledgement;
  }

  async forceCleanup(
    generation: bigint,
    interruptionSha256: Uint8Array,
  ): Promise<{
    generation: bigint;
    interruptionSha256: Uint8Array;
    processGroupReaped: true;
  }> {
    this.#requireGeneration(generation);
    this.forcedCleanups += 1;
    this.#active = false;
    return {
      generation,
      interruptionSha256: new Uint8Array(interruptionSha256),
      processGroupReaped: true,
    };
  }

  finish(generation: bigint): Uint8Array | Promise<Uint8Array> {
    this.#requireGeneration(generation);
    this.#active = false;
    if (this.#failFinish) throw new Error("test-only finish acknowledgement loss");
    if (this.#holdFinish) {
      this.#finishing.resolve(undefined);
      return this.#finishResponse.promise;
    }
    return new Uint8Array();
  }

  abort(generation: bigint): Uint8Array {
    if (this.#active) {
      this.#requireGeneration(generation);
      this.aborts += 1;
      this.#active = false;
    }
    return new Uint8Array();
  }

  releaseInterrupt(): void {
    this.#interruptResponse.resolve(this.#pendingInterruptFrame!);
  }

  releaseFinish(): void {
    this.#finishResponse.resolve(new Uint8Array());
  }

  #requireGeneration(generation: bigint): void {
    if (!this.#active || generation !== this.#generation) {
      throw new Error("relay generation mismatch");
    }
  }
}

export class CompletionRaceRelay implements WorkerRelay {
  readonly finishResponse = deferred<Uint8Array>();
  readonly finishing: Promise<void>;
  interruptions = 0;
  #finishing = deferred<void>();

  constructor() {
    this.finishing = this.#finishing.promise;
  }

  start(): Uint8Array {
    return exchangeRequest("consume", create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: "exl_one",
      workerRef: "worker_local",
      nonce: new Uint8Array(32).fill(0x44),
      hostSignature: signedLease().hostSignature,
    }));
  }

  advance(): Uint8Array {
    const completion = create(AgentTurnCompletionSchema, {
      terminalStatus: TurnStatus.COMPLETED,
      finalParts: [],
    });
    return exchangeRequest("complete", create(CompleteExecutionLeaseRequestSchema, {
      executionLeaseUid: "exl_one",
      resultSha256: sha256(canonicalProtoBytes(AgentTurnCompletionSchema, completion)),
      idempotencyKey: "completion-race",
      agentTurn: completion,
      finalLeaseCumulativeUsage: create(TurnUsageSchema),
    }));
  }

  interrupt(): Uint8Array {
    this.interruptions += 1;
    return new Uint8Array();
  }

  finish(): Promise<Uint8Array> {
    this.#finishing.resolve(undefined);
    return this.finishResponse.promise;
  }

  abort(): Uint8Array {
    return new Uint8Array();
  }
}

export class InvalidRelay implements WorkerRelay {
  active = false;
  aborts = 0;
  readonly generations: bigint[] = [];

  constructor(readonly response: Uint8Array) {}

  start(generation: bigint, _body: Uint8Array): Uint8Array {
    this.active = true;
    this.generations.push(generation);
    return this.response;
  }

  advance(): Uint8Array {
    throw new Error("unreachable");
  }

  interrupt(): never {
    throw new Error("unreachable");
  }

  finish(): Uint8Array {
    throw new Error("unreachable");
  }

  abort(): Uint8Array {
    if (this.active) this.aborts += 1;
    this.active = false;
    return new Uint8Array();
  }
}

export class ScriptedRelay implements WorkerRelay {
  active = false;
  aborts = 0;

  constructor(
    readonly consumeRequest: Uint8Array,
    readonly completeRequest: Uint8Array,
  ) {}

  start(): Uint8Array {
    this.active = true;
    return this.consumeRequest;
  }

  advance(): Uint8Array {
    if (!this.active) throw new Error("inactive relay");
    return this.completeRequest;
  }

  interrupt(): never {
    throw new Error("unreachable");
  }

  finish(): Uint8Array {
    throw new Error("unreachable");
  }

  abort(): Uint8Array {
    if (this.active) this.aborts += 1;
    this.active = false;
    return new Uint8Array();
  }
}

export class ManualDeadlineScheduler implements HostWorkerDeadlineScheduler {
  #now: Date;
  readonly #waiters = new Set<{
    readonly deadline: number;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
    readonly signal: AbortSignal;
    readonly abort: () => void;
  }>();

  constructor(now: Date) {
    this.#now = new Date(now.getTime());
  }

  now(): Date {
    return new Date(this.#now.getTime());
  }

  waitUntil(deadline: Date, signal: AbortSignal): Promise<void> {
    if (deadline.getTime() <= this.#now.getTime()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = {
        deadline: deadline.getTime(),
        resolve,
        reject,
        signal,
        abort: (): void => {},
      };
      waiter.abort = (): void => {
        this.#waiters.delete(waiter);
        reject(new Error("deadline cancelled"));
      };
      signal.addEventListener("abort", waiter.abort, { once: true });
      this.#waiters.add(waiter);
    });
  }

  advanceTo(now: Date): void {
    if (now.getTime() < this.#now.getTime()) throw new Error("test clock regressed");
    this.#now = new Date(now.getTime());
    for (const waiter of [...this.#waiters]) {
      if (waiter.deadline > this.#now.getTime()) continue;
      this.#waiters.delete(waiter);
      waiter.signal.removeEventListener("abort", waiter.abort);
      waiter.resolve();
    }
  }
}

export class RecoveryForceRelay implements WorkerRelay {
  readonly attempts: { generation: bigint; digest: Uint8Array }[] = [];

  constructor(private failuresRemaining: number) {}

  start(): never { throw new Error("recovery must not start a Worker"); }
  advance(): never { throw new Error("recovery must not advance a Worker"); }
  interrupt(): never { throw new Error("recovery must not interrupt a Worker"); }
  finish(): never { throw new Error("recovery must not finish a Worker"); }
  abort(): never { throw new Error("recovery must not abort a Worker"); }

  async forceCleanup(generation: bigint, digest: Uint8Array) {
    this.attempts.push({ generation, digest: new Uint8Array(digest) });
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("test-only transient proof query failure");
    }
    return {
      generation,
      interruptionSha256: new Uint8Array(digest),
      processGroupReaped: true as const,
    };
  }
}

export class InvalidRecoveryForceRelay implements WorkerRelay {
  attempts = 0;

  start(): never { throw new Error("recovery must not start a Worker"); }
  advance(): never { throw new Error("recovery must not advance a Worker"); }
  interrupt(): never { throw new Error("recovery must not interrupt a Worker"); }
  finish(): never { throw new Error("recovery must not finish a Worker"); }
  abort(): never { throw new Error("recovery must not abort a Worker"); }

  async forceCleanup(generation: bigint, digest: Uint8Array) {
    this.attempts += 1;
    const changed = new Uint8Array(digest);
    changed[0] = (changed[0] ?? 0) ^ 0xff;
    return {
      generation,
      interruptionSha256: changed,
      processGroupReaped: true as const,
    };
  }
}

export function equalTestBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitForCondition(
  condition: () => boolean,
  attempts = 100,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("condition was not reached");
}

export function requireCompletedResult(
  result: HostWorkerExecutionResult,
): asserts result is HostWorkerCompletedResult {
  if (result.outcome !== "completed") {
    throw new Error("expected completed Host Worker execution result");
  }
}

export function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-worker-coordinator-"));
  directories.push(directory);
  return join(directory, "host.sqlite3");
}

export function openPrepared(): DurableSpaceLedgerRepository {
  const repository = new DurableSpaceLedgerRepository(databasePath(), () => NOW);
  prepare(repository);
  return repository;
}

export function prepare(repository: DurableSpaceLedgerRepository): void {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_owner",
    principalUid: "pri_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: timestamp(-60),
  });
  const agent = create(ParticipantSchema, {
    participantUid: "prt_agent",
    principalUid: "pri_agent",
    agentUid: "agt_agent",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Agent",
    createdAt: timestamp(-60),
  });
  const thread = create(ThreadSchema, {
    threadUid: "thr_main",
    spaceUid: "spc_alpha",
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(-60),
    updatedAt: timestamp(-60),
  });
  repository.createSpace({
    space: create(SpaceSchema, {
      spaceUid: "spc_alpha",
      name: "Alpha",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: thread.threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(-60),
      updatedAt: timestamp(-60),
    }),
    defaultThread: thread,
    creator: owner,
  });
  repository.admitParticipant("spc_alpha", agent);
  const input = create(TurnSchema, {
    turnUid: "trn_input",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: owner.participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: "trn_input",
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
    })],
    createdAt: timestamp(-50),
    completedAt: timestamp(-50),
  });
  const target = create(TurnSchema, {
    turnUid: "trn_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: agent.participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: input.turnUid,
    replyToTurnUid: input.turnUid,
    status: TurnStatus.QUEUED,
    createdAt: timestamp(-49),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid: "dsp_one",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    inputTurnUid: input.turnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: agent.participantUid,
      turnUid: target.turnUid,
      turnStatus: target.status,
    })],
    createdAt: timestamp(-50),
  });
  repository.append("spc_alpha", {
    participantUid: owner.participantUid,
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, { dispatch, inputTurn: input, targetTurns: [target] }),
      },
    }),
  });
}

export function session(
  providerSessionPersistence = AgentProviderSessionPersistence.UNSPECIFIED,
) {
  return create(AgentSessionSchema, {
    agentSessionUid: "ags_one",
    agentUid: "agt_agent",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: AgentSessionState.READY,
    providerSessionPersistence,
    ...(providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT
      ? { providerStateRef: "spaces.test.provider-state.v1" }
      : {}),
    createdAt: timestamp(-60),
    updatedAt: timestamp(-60),
  });
}

export function codexFixtureProcessCount(fixture: string): number {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout)
    .split("\n")
    .filter((line) => line.includes(fixture) && !line.includes("bun test"))
    .length;
}

export function materializedContext() {
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid: "trn_input",
    turns: [create(MaterializedTurnSchema, {
      turnUid: "trn_input",
      participantUid: "prt_owner",
      threadUid: "thr_main",
      spaceUid: "spc_alpha",
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
        }),
      })],
    })],
  });
}

export function secondMaterializedContext() {
  return laterMaterializedContext("two");
}

export function thirdMaterializedContext() {
  return laterMaterializedContext("three");
}

export function fourthMaterializedContext() {
  return laterMaterializedContext("four");
}

export function laterMaterializedContext(ordinal: "two" | "three" | "four") {
  const inputTurnUid = `trn_input_${ordinal}`;
  return create(MaterializedExecutionContextSchema, {
    inputTurnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurnUid,
      participantUid: "prt_owner",
      threadUid: "thr_main",
      spaceUid: "spc_alpha",
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
        }),
      })],
    })],
  });
}

export function projection(repository: DurableSpaceLedgerRepository) {
  const snapshot = repository.snapshot("spc_alpha");
  const turn = snapshot.turns.find((candidate) => candidate.turnUid === "trn_agent");
  const text = turn?.parts[0]?.part.case === "text"
    ? turn.parts[0].part.value.text
    : undefined;
  return {
    turnStatus: turn?.status,
    dispatchStatus: snapshot.dispatches[0]?.status,
    text,
    leaseState: repository.findExecutionLease("exl_one")?.state,
    sessionState: repository.findAgentSession("ags_one")?.state,
    sequence: repository.lastSequence("spc_alpha"),
  };
}

export function timestamp(offsetSeconds: number) {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(NOW.getTime() / 1_000) + offsetSeconds),
  });
}

export function ed25519PublicKey(): Uint8Array {
  const der = keyPair.publicKey.export({ format: "der", type: "spki" });
  return der.subarray(der.byteLength - 32);
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export function concat(...values: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(values.map((value) => Buffer.from(value)));
}

export function exchangeRequest(
  requestCase: "consume" | "complete",
  value: MessageShape<typeof ConsumeExecutionLeaseRequestSchema> |
    MessageShape<typeof CompleteExecutionLeaseRequestSchema>,
): Uint8Array {
  const request = requestCase === "consume"
    ? { case: "consume" as const, value: value as MessageShape<typeof ConsumeExecutionLeaseRequestSchema> }
    : { case: "complete" as const, value: value as MessageShape<typeof CompleteExecutionLeaseRequestSchema> };
  return canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
    WorkerLeaseExchangeRequestSchema,
    { request },
  ));
}

export function createError() {
  return {
    $typeName: "spaces.v1.Error" as const,
    code: 11,
    message: "worker exited",
    retryable: true,
    details: [],
  };
}
