import { create, fromBinary } from "@bufbuild/protobuf";
import { createHash, sign } from "node:crypto";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  type Dispatch,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type MaterializedContentPart,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentTurnAskIntentSchema,
  AgentTurnProgressSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AskKind,
  AskOptionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  ProductionWorkerRuntime,
  type HarnessRunner,
} from "../../worker/src/production-runtime.ts";
import {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
  WorkerLaunchProfile,
} from "./host-worker-execution-coordinator.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";
import type { Gate3AAskAnswerRegistry } from "./gate3a-ask-answer-registry.ts";
import type { TransportTestFixture } from "./transport-test-fixture.ts";
import {
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";

const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");
const WORKER_REF = "spaces.gate3a.echo-worker-v1";

/** Development-only hosted agent identity, distinct per installed profile. */
export interface Gate3AHostedAgentProfile {
  readonly participantUid: string;
  readonly principalUid: string;
  readonly agentUid: string;
  readonly displayName: string;
  readonly replyPrefix: string;
}

export const GATE3A_ECHO_PROFILE: Gate3AHostedAgentProfile = {
  participantUid: transportTestUid("prt", 7_600),
  principalUid: transportTestUid("pri", 7_600),
  agentUid: transportTestUid("agt", 7_600),
  displayName: "Echo Agent (Development Only)",
  replyPrefix: "Connected through SpacesKit. I received: ",
};

export const GATE3A_SECOND_ECHO_PROFILE: Gate3AHostedAgentProfile = {
  participantUid: transportTestUid("prt", 7_601),
  principalUid: transportTestUid("pri", 7_601),
  agentUid: transportTestUid("agt", 7_601),
  displayName: "Second Echo Agent (Development Only)",
  replyPrefix: "Second agent through SpacesKit. I received: ",
};

/** Options controlling what a development hosted agent does while it executes. */
export interface Gate3AHostedAgentOptions {
  /**
   * Raises exactly one Ask attributed to this hosted agent per served Turn.
   * The Ask is keyed by the Turn's derived ExecutionLease, so a restarted Host
   * replaying the same Turn re-reads the durable Ask instead of raising a new one.
   *
   * Nothing here answers that Ask. The authenticated human answers it over the
   * public `AskService.AnswerAsk` route, which is the only way an Ask is ever
   * resolved; the agent simply blocks until that happens.
   */
  readonly raiseAsk?: boolean;
  /**
   * The Router's public answer slot. Each served Turn registers its live
   * coordinator here for the duration of the execution, so a public AnswerAsk
   * reaches the exact coordinator holding that Ask.
   */
  readonly askAnswerRegistry?: Gate3AAskAnswerRegistry;
}

/** Development-only real Worker-seam responder for the native Sunday walkthrough. */
export function installGate3AHostedEcho(fixture: TransportTestFixture): {
  readonly participantUid: string;
  readonly stop: () => void;
} {
  return installGate3AHostedAgent(fixture, GATE3A_ECHO_PROFILE);
}

/** Development-only responder installed under an explicit hosted agent profile. */
export function installGate3AHostedAgent(
  fixture: TransportTestFixture,
  profile: Gate3AHostedAgentProfile,
  options: Gate3AHostedAgentOptions = {},
): {
  readonly participantUid: string;
  readonly stop: () => void;
} {
  const admittedSpaces = new Set<string>();
  const claimedTurns = new Set<string>();
  for (const space of fixture.repository.listSpaces()) {
    if (space.status !== SpaceStatus.ACTIVE) continue;
    fixture.repository.admitParticipant(space.spaceUid, create(ParticipantSchema, {
      participantUid: profile.participantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: profile.displayName,
      agentUid: profile.agentUid,
      principalUid: profile.principalUid,
      createdAt: transportTestTimestamp(),
    }));
    admittedSpaces.add(space.spaceUid);
  }
  const stop = fixture.repository.observeCommits((commit) => {
    if (!admittedSpaces.has(commit.spaceUid)) {
      if (fixture.repository.findSpace(commit.spaceUid)?.status !== SpaceStatus.ACTIVE) return;
      fixture.repository.admitParticipant(commit.spaceUid, create(ParticipantSchema, {
        participantUid: profile.participantUid,
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: profile.displayName,
        agentUid: profile.agentUid,
        principalUid: profile.principalUid,
        createdAt: transportTestTimestamp(),
      }));
      admittedSpaces.add(commit.spaceUid);
    }
    const envelope = fixture.repository.replay(commit.spaceUid, commit.lastSequence)[0];
    if (envelope?.event.case !== "ledger" ||
        envelope.event.value.event.case !== "dispatchCreated") return;
    const created = envelope.event.value.event.value;
    const target = created.targetTurns.find(
      (turn) => turn.participantUid === profile.participantUid,
    );
    if (target === undefined || claimedTurns.has(target.turnUid)) return;
    claimedTurns.add(target.turnUid);
    queueMicrotask(() => {
      void executeEcho(fixture, created.inputTurn!, target, created.dispatch!, profile, options)
        .catch((error) => {
          process.stderr.write(`development hosted Echo failed: ${String(error)}\n`);
        });
    });
  });
  return { participantUid: profile.participantUid, stop };
}

async function executeEcho(
  fixture: TransportTestFixture,
  inputTurn: Turn,
  targetTurn: Turn,
  dispatch: Dispatch,
  profile: Gate3AHostedAgentProfile,
  options: Gate3AHostedAgentOptions = {},
): Promise<void> {
  const context = create(MaterializedExecutionContextSchema, {
    inputTurnUid: inputTurn.turnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurn.turnUid,
      participantUid: inputTurn.participantUid,
      threadUid: inputTurn.threadUid,
      spaceUid: inputTurn.spaceUid,
      contentParts: inputTurn.parts.map((part, partIndex) => ({
        $typeName: "spaces.v1.MaterializedContentPart" as const,
        partIndex,
        part,
      })),
    })],
  });
  const clearedManifest = create(ContextManifestSchema, {
    turnUids: [inputTurn.turnUid],
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, clearedManifest)),
  });
  const authority = create(ExecutionAuthoritySchema, {
    resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n },
  });
  const { agentSessionUid, executionLeaseUid } = executionIdentityForTargetTurn(
    targetTurn.turnUid,
  );
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid,
    workerRef: WORKER_REF,
    principalUid: profile.principalUid,
    participantUid: profile.participantUid,
    agentSessionUid,
    dispatchUid: dispatch.dispatchUid,
    turnUid: targetTurn.turnUid,
    executionProfile: ExecutionProfile.NATIVE,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: sha256(new TextEncoder().encode(`${dispatch.dispatchUid}/${targetTurn.turnUid}`)),
    issuedAt: transportTestTimestamp(),
    expiresAt: transportTestTimestamp(300n),
    contextManifest: manifest,
    authority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority)),
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
  });
  const lease = create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(null, concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    ), fixture.privateKey),
  });
  fixture.repository.issueAgentTurnExecutionLease(
    lease,
    create(AgentSessionSchema, {
      agentSessionUid,
      agentUid: profile.agentUid,
      participantUid: profile.participantUid,
      spaceUid: targetTurn.spaceUid,
      threadUid: targetTurn.threadUid,
      harnessRef: "spaces.gate3a.echo",
      providerRef: "spaces.gate3a.echo",
      modelRef: "echo-v1",
      state: AgentSessionState.READY,
      providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
    context,
  );
  const hostSigningKey = fixture.configuration.serverHello.hostSigningKey;
  if (hostSigningKey === undefined) throw new Error("Gate3A Host signing key is missing");
  const coordinator = new HostWorkerExecutionCoordinator(
    fixture.repository,
    new InProcessWorkerRelay(
      hostSigningKey,
      echoHarness(profile, options),
    ),
    options.raiseAsk === true
      ? {
        agentTurnAskRuntime: createAgentTurnAskRuntime(
          () => fixture.configuration.uid("ask"),
        ),
      }
      : {},
  );
  // Publish this execution's coordinator so a public AnswerAsk from the
  // authenticated human can reach the Ask it raises. Released on every exit
  // path: a finished coordinator must never claim a later Ask.
  const release = options.askAnswerRegistry?.register(coordinator);
  try {
    await coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, lease));
  } finally {
    release?.();
  }
}

/**
 * Derives execution identity from the per-target Turn UID rather than the Dispatch UID, so two
 * hosted agents targeted by one Dispatch never collide on AgentSession/ExecutionLease identity.
 */
function executionIdentityForTargetTurn(turnUid: string): {
  readonly agentSessionUid: string;
  readonly executionLeaseUid: string;
} {
  const match = /^trn_([0-9a-f]{32})$/.exec(turnUid);
  const suffix = match?.[1];
  if (
    suffix === undefined ||
    suffix[12] !== "7" ||
    !["8", "9", "a", "b"].includes(suffix[16]!)
  ) {
    throw new DurableLedgerInvariantError(
      "Gate3A target Turn UID must be a typed UUIDv7",
    );
  }
  return {
    agentSessionUid: `ags_${suffix}`,
    executionLeaseUid: `exl_${suffix}`,
  };
}

const echoHarness = (
  profile: Gate3AHostedAgentProfile,
  options: Gate3AHostedAgentOptions,
): HarnessRunner => async (context) => {
  await context.bindAgentSessionProvider(
    `gate3a-echo:${context.lease.agentSessionUid}`,
    `gate3a-echo-bind:${context.lease.agentSessionUid}`,
    AgentProviderSessionPersistence.EPHEMERAL,
  );
  const prompt = promptText(context.materializedContext.turns[0]?.contentParts ?? []);
  const prefix = profile.replyPrefix;
  await context.reportProgress(create(AgentTurnProgressSchema, {
    progress: {
      case: "partAdded",
      value: create(TurnPartAddedSchema, {
        turnUid: context.lease.turnUid!,
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: prefix }) },
        }),
      }),
    },
  }));
  await context.reportProgress(create(AgentTurnProgressSchema, {
    progress: {
      case: "partDelta",
      value: create(TurnPartDeltaSchema, {
        turnUid: context.lease.turnUid!,
        partIndex: 0,
        appendText: prompt,
      }),
    },
  }));
  if (options.raiseAsk === true && context.requestAsk !== undefined) {
    await context.requestAsk(
      create(AgentTurnAskIntentSchema, {
        kind: AskKind.QUESTION,
        prompt: "Which recovery path should this agent use?",
        body: "Development-only Gate 3A Ask raised by the hosted agent itself.",
        options: [
          create(AskOptionSchema, {
            optionKey: "cold_snapshot",
            label: "Cold snapshot",
            description: "Replace the subscription with a fresh H2 snapshot.",
          }),
          create(AskOptionSchema, {
            optionKey: "retry_resume",
            label: "Retry resume",
            description: "Retry from the current stream cursor.",
          }),
        ],
        allowsFreeText: true,
      }),
      // Derived from the lease, which is derived from the target Turn UID, so a
      // restart replaying the same Turn is durably idempotent.
      `gate3a-hosted-ask:${context.lease.executionLeaseUid}`,
    );
  }
  const text = prefix + prompt;
  return {
    text,
    finalParts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text }) },
    })],
  };
};

class InProcessWorkerRelay implements WorkerRelay {
  #generation = 0n;
  #runtime: ProductionWorkerRuntime | undefined;
  #execution: Promise<unknown> | undefined;
  #executionSettled = false;
  #outbound = deferred<Uint8Array>();
  #inbound = deferred<Uint8Array>();

  constructor(
    private readonly hostSigningKey: NonNullable<
      TransportTestFixture["configuration"]["serverHello"]["hostSigningKey"]
    >,
    private readonly harness: HarnessRunner,
  ) {}

  start(generation: bigint, body: Uint8Array, _profile = WorkerLaunchProfile.NONE) {
    this.#generation = generation;
    this.#prepareExchange();
    this.#runtime = new ProductionWorkerRuntime({
      workerRef: WORKER_REF,
      hostSigningKey: this.hostSigningKey,
      now: () => TRANSPORT_TEST_DATE,
      harness: this.harness,
      channel: {
        exchange: (request) => {
          this.#outbound.resolve(request);
          return this.#inbound.promise;
        },
      },
    });
    this.#executionSettled = false;
    this.#execution = this.#runtime.execute(body, generation);
    this.#execution.then(
      () => { this.#executionSettled = true; },
      () => { this.#executionSettled = true; },
    );
    this.#execution.catch(() => {});
    return this.#nextRequest();
  }

  advance(generation: bigint, body: Uint8Array) {
    this.#requireGeneration(generation);
    const inbound = this.#inbound;
    this.#prepareExchange();
    inbound.resolve(body);
    return this.#nextRequest();
  }

  interrupt(generation: bigint, body: Uint8Array) {
    this.#requireGeneration(generation);
    return this.#runtime!.interrupt(generation, body);
  }

  async finish(generation: bigint, body: Uint8Array): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    const exchange = fromBinary(WorkerLeaseExchangeResponseSchema, body);
    if (exchange.response.case === "acknowledgeInterruption") {
      this.#runtime!.confirmInterruption(generation, body);
    } else {
      this.#inbound.resolve(body);
    }
    await this.#execution;
    this.#generation = 0n;
    this.#runtime = undefined;
    return new Uint8Array();
  }

  async abort(generation: bigint): Promise<Uint8Array> {
    if (this.#generation === 0n) return new Uint8Array();
    this.#requireGeneration(generation);
    if (!this.#executionSettled) this.#inbound.reject(new Error("relay aborted"));
    await this.#execution?.catch(() => {});
    this.#generation = 0n;
    this.#runtime = undefined;
    return new Uint8Array();
  }

  #prepareExchange(): void {
    this.#outbound = deferred();
    this.#inbound = deferred();
  }

  #nextRequest(): Promise<Uint8Array> {
    return Promise.race([
      this.#outbound.promise,
      this.#execution!.then(() => { throw new Error("missing Worker request"); }),
    ]);
  }

  #requireGeneration(generation: bigint): void {
    if (generation !== this.#generation) throw new Error("relay generation mismatch");
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

function concat(...values: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(values.map((value) => Buffer.from(value)));
}

function promptText(parts: readonly MaterializedContentPart[]): string {
  const values: string[] = [];
  for (const value of parts) {
    if (value.part?.part.case === "text") values.push(value.part.part.value.text);
  }
  return values.join(" ");
}
