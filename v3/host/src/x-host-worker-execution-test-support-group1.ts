import {
  create,
  fromBinary,
  type MessageShape,
} from "@bufbuild/protobuf";

import {
  sign,
} from "node:crypto";

import {
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  ExecutionProfile,
  SpaceLedgerEventSchema,
  TextPartSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AgentTurnCompletionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionNetworkMode,
  ExecutionObligationsSchema,
  MaterializedExecutionContextSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnAskIntentSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  RequestAgentTurnAskRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";

import {
  processArgumentVectorSha256,
  RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
} from "../../worker/src/codex-app-server-harness.ts";
import {
  ProductionWorkerRuntime,
  type HarnessRunner,
} from "../../worker/src/production-runtime.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  WorkerLaunchProfile,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";

import {
  NOW,
  SIGNING_DOMAIN,
  TEST_INSTALLED_CODEX_SEAL,
  concat,
  deferred,
  ed25519PublicKey,
  equalTestBytes,
  exchangeRequest,
  fourthMaterializedContext,
  keyPair,
  materializedContext,
  secondMaterializedContext,
  sha256,
  thirdMaterializedContext,
  timestamp,
  type Deferred,
} from "./x-host-worker-execution-test-support-group0.ts";

export class InProcessWorkerRelay implements WorkerRelay {
  readonly generations: bigint[] = [];
  readonly launchProfiles: WorkerLaunchProfile[] = [];
  readonly launchSealSha256: Array<Uint8Array | undefined> = [];
  aborts = 0;
  active = false;
  #generation = 0n;
  #execution?: Promise<unknown>;
  #runtime: ProductionWorkerRuntime | undefined;
  #executionSettled = false;
  #outboundRequest?: Deferred<Uint8Array>;
  #inboundResponse?: Deferred<Uint8Array>;
  #forcedCleanupProof: {
    readonly generation: bigint;
    readonly interruptionSha256: Uint8Array;
    readonly processGroupReaped: true;
  } | undefined;

  constructor(
    readonly harness: HarnessRunner,
    readonly hooks?: {
      readonly ordinaryUsageObserved: () => void;
      readonly releaseOrdinaryUsage: Promise<void>;
    },
  ) {}

  installedCodexSeal(): Uint8Array {
    return Uint8Array.from(TEST_INSTALLED_CODEX_SEAL);
  }

  async start(
    generation: bigint,
    body: Uint8Array,
    launchProfile = WorkerLaunchProfile.NONE,
    installedProviderSeal?: InstalledProviderSeal,
  ): Promise<Uint8Array> {
    if (this.active) throw new Error("relay generation already active");
    this.active = true;
    this.#generation = generation;
    this.#executionSettled = false;
    this.#forcedCleanupProof = undefined;
    this.generations.push(generation);
    this.launchProfiles.push(launchProfile);
    this.launchSealSha256.push(
      installedProviderSeal === undefined
        ? undefined
        : Uint8Array.from(installedProviderSeal.sha256),
    );
    this.#prepareExchange();
    const runtime = new ProductionWorkerRuntime({
      workerRef: "worker_local",
      hostSigningKey: create(PublicSigningKeySchema, {
        algorithm: SigningAlgorithm.ED25519,
        publicKey: ed25519PublicKey(),
      }),
      now: () => NOW,
      harness: this.harness,
      ...(launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1
        ? { nativeProviderStateRefs: { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF } }
        : {}),
      channel: {
        exchange: (request) => {
          const decoded = fromBinary(WorkerLeaseExchangeRequestSchema, request);
          if (
            this.hooks !== undefined &&
            decoded.request.case === "reportUsage" &&
            !decoded.request.value.settlementAfterRevocation
          ) {
            this.hooks.ordinaryUsageObserved();
            void this.hooks.releaseOrdinaryUsage.then(() => {
              this.#outboundRequest!.resolve(request);
            });
          } else {
            this.#outboundRequest!.resolve(request);
          }
          return this.#inboundResponse!.promise;
        },
      },
    });
    this.#runtime = runtime;
    this.#execution = runtime.execute(body);
    this.#execution.then(
      () => { this.#executionSettled = true; },
      () => { this.#executionSettled = true; },
    );
    this.#execution.catch(() => {});
    return this.#raceRequest(this.#outboundRequest!.promise, "missing Worker request");
  }

  async advance(generation: bigint, body: Uint8Array): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    const response = this.#inboundResponse!;
    this.#prepareExchange();
    response.resolve(body);
    return this.#raceRequest(this.#outboundRequest!.promise, "missing Worker request");
  }

  interrupt(generation: bigint, body: Uint8Array): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    return this.#runtime!.interrupt(generation, body);
  }

  async forceCleanup(generation: bigint, interruptionSha256: Uint8Array) {
    if (this.#forcedCleanupProof !== undefined) {
      if (
        this.#forcedCleanupProof.generation !== generation ||
        !equalTestBytes(
          this.#forcedCleanupProof.interruptionSha256,
          interruptionSha256,
        )
      ) {
        throw new Error("relay force-cleanup binding mismatch");
      }
      return this.#forcedCleanupProof;
    }
    this.#requireGeneration(generation);
    this.#forcedCleanupProof = {
      generation,
      interruptionSha256: new Uint8Array(interruptionSha256),
      processGroupReaped: true as const,
    };
    this.#withdraw();
    return this.#forcedCleanupProof;
  }

  async finish(generation: bigint, body: Uint8Array): Promise<Uint8Array> {
    this.#requireGeneration(generation);
    const exchange = fromBinary(WorkerLeaseExchangeResponseSchema, body);
    if (exchange.response.case === "acknowledgeInterruption") {
      this.#runtime!.confirmInterruption(generation, body);
      await this.#execution?.catch(() => {});
    } else {
      this.#inboundResponse!.resolve(body);
      await this.#execution;
    }
    this.#withdraw();
    return new Uint8Array();
  }

  async abort(generation: bigint, _body: Uint8Array): Promise<Uint8Array> {
    if (!this.active) return new Uint8Array();
    this.#requireGeneration(generation);
    this.aborts += 1;
    const failure = new Error("relay aborted");
    if (!this.#executionSettled) this.#inboundResponse?.reject(failure);
    await this.#execution?.catch(() => {});
    this.#withdraw();
    return new Uint8Array();
  }

  #prepareExchange(): void {
    this.#outboundRequest = deferred();
    this.#inboundResponse = deferred();
  }

  async #raceRequest(request: Promise<Uint8Array>, message: string): Promise<Uint8Array> {
    return Promise.race([
      request,
      this.#execution!.then(() => { throw new Error(message); }),
    ]);
  }

  #requireGeneration(generation: bigint): void {
    if (!this.active || generation !== this.#generation) {
      throw new Error("relay generation mismatch");
    }
  }

  #withdraw(): void {
    this.active = false;
    this.#generation = 0n;
    this.#runtime = undefined;
  }
}

export class ControlledAgentTurnAskRelay implements WorkerRelay {
  readonly preparedDelivered =
    deferred<MessageShape<typeof WorkerLeaseExchangeResponseSchema>>();
  readonly acknowledgementDelivered =
    deferred<MessageShape<typeof WorkerLeaseExchangeResponseSchema>>();
  readonly replayedPreparedDelivered =
    deferred<MessageShape<typeof WorkerLeaseExchangeResponseSchema>>();
  readonly interruptionDelivered =
    deferred<MessageShape<typeof ExecutionLeaseInterruptionSchema>>();
  readonly #acknowledgementFrame = deferred<Uint8Array>();
  #acknowledgementRequest?: Uint8Array;
  advanceCount = 0;
  aborts = 0;

  constructor(
    readonly token: ExecutionLease,
    readonly intent: MessageShape<typeof AgentTurnAskIntentSchema>,
    readonly requestIdempotencyKey: string,
    readonly completionIdempotencyKey: string,
    readonly replayAskAfterAcknowledgement = false,
  ) {}

  start(): Uint8Array {
    return exchangeRequest(
      "consume",
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: this.token.executionLeaseUid,
        workerRef: this.token.workerRef,
        nonce: this.token.nonce,
        hostSignature: this.token.hostSignature,
      }),
    );
  }

  advance(
    _generation: bigint,
    body: Uint8Array,
  ): Uint8Array | Promise<Uint8Array> {
    const response = fromBinary(WorkerLeaseExchangeResponseSchema, body);
    this.advanceCount += 1;
    if (this.advanceCount === 1) {
      if (response.response.case !== "consume") {
        throw new Error("expected consume response");
      }
      return this.#requestAskFrame();
    }
    if (this.advanceCount === 2) {
      this.preparedDelivered.resolve(response);
      return this.#acknowledgementFrame.promise;
    }
    if (this.advanceCount === 3) {
      this.acknowledgementDelivered.resolve(response);
      if (this.replayAskAfterAcknowledgement) {
        return this.#requestAskFrame();
      }
      return this.#completionFrame();
    }
    if (this.advanceCount === 4 && this.replayAskAfterAcknowledgement) {
      this.replayedPreparedDelivered.resolve(response);
      if (this.#acknowledgementRequest === undefined) {
        throw new Error("Ask acknowledgement request is missing");
      }
      return this.#acknowledgementRequest;
    }
    if (this.advanceCount === 5 && this.replayAskAfterAcknowledgement) {
      return this.#completionFrame();
    }
    throw new Error("unexpected Worker advance");
  }

  #completionFrame(): Uint8Array {
      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
        finalParts: [],
      });
      return exchangeRequest(
        "complete",
        create(CompleteExecutionLeaseRequestSchema, {
          executionLeaseUid: this.token.executionLeaseUid,
          resultSha256: sha256(
            canonicalProtoBytes(AgentTurnCompletionSchema, completion),
          ),
          idempotencyKey: this.completionIdempotencyKey,
          agentTurn: completion,
          finalLeaseCumulativeUsage: create(TurnUsageSchema),
        }),
      );
  }

  #requestAskFrame(): Uint8Array {
    return canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "requestAsk",
          value: create(RequestAgentTurnAskRequestSchema, {
            executionLeaseUid: this.token.executionLeaseUid,
            acknowledgedProgressSeq: 0n,
            intent: this.intent,
            idempotencyKey: this.requestIdempotencyKey,
          }),
        },
      }),
    );
  }

  acknowledge(
    askUid: string,
    deliverySha256: Uint8Array,
    idempotencyKey: string,
  ): void {
    const frame = canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "acknowledgeAskResolution",
          value: create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
            askUid,
            executionLeaseUid: this.token.executionLeaseUid,
            deliverySha256,
            idempotencyKey,
          }),
        },
      }),
    );
    this.#acknowledgementRequest = frame;
    this.respondAfterPrepared(frame);
  }

  respondAfterPrepared(frame: Uint8Array): void {
    this.#acknowledgementFrame.resolve(frame);
  }

  interrupt(_generation: bigint, body: Uint8Array): Uint8Array {
    const interruption = fromBinary(ExecutionLeaseInterruptionSchema, body);
    this.interruptionDelivered.resolve(interruption);
    return canonicalProtoBytes(
      WorkerLeaseExchangeRequestSchema,
      create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "acknowledgeInterruption",
          value: create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
            executionLeaseUid: this.token.executionLeaseUid,
            interruptionSha256: sha256(body),
            idempotencyKey: "controlled-ask-interruption-ack",
            cleanupDisposition:
              ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
          }),
        },
      }),
    );
  }

  finish(): Uint8Array {
    return new Uint8Array();
  }

  abort(): Uint8Array {
    this.aborts += 1;
    return new Uint8Array();
  }
}

export async function drainMicrotasks(): Promise<void> {
  for (let step = 0; step < 8; step += 1) await Promise.resolve();
}

export function appendSecondAgentDispatch(repository: DurableSpaceLedgerRepository): void {
  appendLaterAgentDispatch(repository, "two", -20);
}

export function appendThirdAgentDispatch(repository: DurableSpaceLedgerRepository): void {
  appendLaterAgentDispatch(repository, "three", -10);
}

export function appendFourthAgentDispatch(repository: DurableSpaceLedgerRepository): void {
  appendLaterAgentDispatch(repository, "four", -5);
}

export function appendLaterAgentDispatch(
  repository: DurableSpaceLedgerRepository,
  ordinal: "two" | "three" | "four",
  createdOffset: number,
): void {
  const inputTurnUid = `trn_input_${ordinal}`;
  const targetTurnUid = `trn_agent_${ordinal}`;
  const dispatchUid = `dsp_${ordinal}`;
  const input = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: "prt_owner",
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
    })],
    createdAt: timestamp(createdOffset),
    completedAt: timestamp(createdOffset),
  });
  const target = create(TurnSchema, {
    turnUid: targetTurnUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: "prt_agent",
    dispatchUid,
    rootTurnUid: input.turnUid,
    replyToTurnUid: input.turnUid,
    status: TurnStatus.QUEUED,
    createdAt: timestamp(createdOffset + 1),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    inputTurnUid: input.turnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: "prt_agent",
      turnUid: target.turnUid,
      turnStatus: target.status,
    })],
    createdAt: timestamp(createdOffset),
  });
  repository.append("spc_alpha", {
    participantUid: "prt_owner",
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch,
          inputTurn: input,
          targetTurns: [target],
        }),
      },
    }),
  });
}

export function signedLease(
  executionProfile = ExecutionProfile.NATIVE,
  launch?: {
    home: string;
    command: readonly string[];
    environment: Readonly<Record<string, string>>;
    executableRef?: string;
  },
  maximumWallTimeMs?: bigint,
): ExecutionLease {
  const context = materializedContext();
  const clearedManifest = create(ContextManifestSchema, {
    turnUids: ["trn_input"],
    ...(launch === undefined ? {} : {
      workspacePathPrefixes: [launch.home],
      environmentKeyRefs: Object.keys(launch.environment).sort(),
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
    }),
    canonicalSha256: new Uint8Array(),
  });
  const manifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, clearedManifest)),
  });
  const authority = create(ExecutionAuthoritySchema, {
    ...(launch === undefined ? {} : {
      workspacePathPrefixes: [launch.home],
      networkPolicy: { mode: ExecutionNetworkMode.NONE },
      process: {
        executableRefs: [
          launch.executableRef ?? RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
        ],
        argumentVectorSha256s: [processArgumentVectorSha256(launch.command)],
        environmentKeyRefs: Object.keys(launch.environment).sort(),
        maximumChildProcessCount: 1,
      },
    }),
    resources: {
      maximumOutputBytes: 4_096n,
      maximumContextBytes: 4_096n,
      ...(maximumWallTimeMs === undefined ? {} : { maximumWallTimeMs }),
    },
  });
  const unsigned = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_one",
    workerRef: "worker_local",
    principalUid: "pri_agent",
    participantUid: "prt_agent",
    agentSessionUid: "ags_one",
    dispatchUid: "dsp_one",
    turnUid: "trn_agent",
    executionProfile,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(0x44),
    issuedAt: timestamp(-30),
    expiresAt: timestamp(60),
    contextManifest: manifest,
    authority,
    authoritySha256: sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority)),
    purpose: ExecutionLeasePurpose.AGENT_TURN,
    hostSignature: new Uint8Array(),
    materializedContextSha256: sha256(
      canonicalProtoBytes(MaterializedExecutionContextSchema, context),
    ),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(null, concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    ), keyPair.privateKey),
  });
}

export function signedUsageLease(
  maximumTokenCount: bigint,
  executionProfile = ExecutionProfile.NATIVE,
  launch?: {
    home: string;
    command: readonly string[];
    environment: Readonly<Record<string, string>>;
    executableRef?: string;
  },
): ExecutionLease {
  const value = signedLease(executionProfile, launch);
  value.authority!.resources!.maximumTokenCount = maximumTokenCount;
  value.authority!.obligations = create(ExecutionObligationsSchema, {
    reportUsage: true,
  });
  value.authoritySha256 = sha256(
    canonicalProtoBytes(ExecutionAuthoritySchema, value.authority!),
  );
  value.hostSignature = new Uint8Array();
  value.hostSignature = sign(
    null,
    concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, value),
    ),
    keyPair.privateKey,
  );
  return value;
}

export function secondTurnLease(value: ExecutionLease): ExecutionLease {
  return retargetTurnLease(value, "two", 0x55);
}

export function thirdTurnLease(value: ExecutionLease): ExecutionLease {
  return retargetTurnLease(value, "three", 0x56);
}

export function fourthTurnLease(value: ExecutionLease): ExecutionLease {
  return retargetTurnLease(value, "four", 0x57);
}

export function retargetTurnLease(
  value: ExecutionLease,
  ordinal: "two" | "three" | "four",
  nonceByte: number,
): ExecutionLease {
  value.executionLeaseUid = `exl_${ordinal}_turn`;
  value.dispatchUid = `dsp_${ordinal}`;
  value.turnUid = `trn_agent_${ordinal}`;
  value.nonce = new Uint8Array(32).fill(nonceByte);
  const clearedManifest = create(ContextManifestSchema, {
    ...value.contextManifest!,
    turnUids: [`trn_input_${ordinal}`],
    canonicalSha256: new Uint8Array(),
  });
  value.contextManifest = create(ContextManifestSchema, {
    ...clearedManifest,
    canonicalSha256: sha256(
      canonicalProtoBytes(ContextManifestSchema, clearedManifest),
    ),
  });
  value.contextManifestSha256 = value.contextManifest.canonicalSha256;
  value.materializedContextSha256 = sha256(canonicalProtoBytes(
    MaterializedExecutionContextSchema,
    ordinal === "two"
      ? secondMaterializedContext()
      : ordinal === "three"
      ? thirdMaterializedContext()
      : fourthMaterializedContext(),
  ));
  value.hostSignature = new Uint8Array();
  value.hostSignature = sign(null, concat(
    SIGNING_DOMAIN,
    canonicalProtoBytes(ExecutionLeaseSchema, value),
  ), keyPair.privateKey);
  return value;
}

export function signedRecoveryLease(predecessor: ExecutionLease): ExecutionLease {
  const unsigned = create(ExecutionLeaseSchema, {
    ...predecessor,
    executionLeaseUid: "exl_two",
    nonce: new Uint8Array(32).fill(0x45),
    issuedAt: timestamp(-10),
    expiresAt: timestamp(120),
    predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
    hostSignature: new Uint8Array(),
  });
  return create(ExecutionLeaseSchema, {
    ...unsigned,
    hostSignature: sign(null, concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    ), keyPair.privateKey),
  });
}
