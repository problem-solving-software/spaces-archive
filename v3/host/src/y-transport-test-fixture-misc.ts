import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { DurationSchema, TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type {
  ClientHello,
  PublicSigningKey,
  ServerHello,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  LimitsSchema,
  PrincipalKind,
  PrincipalSchema,
  PublicSigningKeySchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  publicSigningKeyFingerprint,
  sessionAuthSigningMaterial,
} from "../../sdk/ts/src/session-auth.ts";
import {
  DurableSpaceLedgerRepository,
  grantPromptPolicyRevisionSha256,
  type DurableGrantPromptCapabilityPolicy,
} from "./durable-space-ledger.ts";
import type {
  HostExecutionCancellationController,
  HostAuthorizationPolicy,
  HostRouterConfiguration,
  HostTrustStore,
  TrustedClientRecord,
  TrustedPrincipalRecord,
} from "./host-router.ts";
import {
  createIncompleteAskRouterForTesting,
  DurableHostRouter,
} from "./host-router.ts";
import { DurableWireAskController } from "./durable-wire-ask-controller.ts";
import { BridgeRpcService, DurableBridgeService } from "./bridge-service.ts";
import {
  DurableLedgerBridgeEventSource,
  DurableLedgerBridgeLifecycleEventSink,
} from "./durable-ledger-bridge-source.ts";
import {
  GrantDecision,
  GrantLevel,
  SecurityProfileSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { WorkRpcService } from "./work-service.ts";
import { principalAuthorizationChangeDigestSha256 } from "./principal-authorization-feed.ts";

import {
  CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
  VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
} from "./y-transport-test-fixture-group1.ts";

export const TRANSPORT_TEST_DATE = new Date("2026-07-14T18:00:00.000Z");

export const CLI_PARITY_EXECUTOR_AUTH_SEED_HEX = "4a".repeat(32);

export const CLI_PARITY_EXECUTOR_PARTICIPANT_UID = transportTestUid("prt", 7_304);

export function transportTestUid(prefix: string, value: number): string {
  const counter = value.toString(16).padStart(3, "0").slice(-3);
  const suffix = value.toString(16).padStart(15, "0").slice(-15);
  return `${prefix}_018f0e7e2a0b7${counter}8${suffix}`;
}

export function transportTestTimestamp(offset = 0n) {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(TRANSPORT_TEST_DATE.getTime() / 1_000)) + offset,
  });
}

export function cliParityExecutorRecord(): TrustedPrincipalRecord {
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(CLI_PARITY_EXECUTOR_AUTH_SEED_HEX, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  });
  const publicDer = createPublicKey({
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    format: "pem",
  }).export({ type: "spki", format: "der" });
  return {
    principal: create(PrincipalSchema, {
      principalUid: CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
      kind: PrincipalKind.HUMAN,
      displayName: "CLI Supervised Executor",
      localOwner: false,
    }),
    participant: create(ParticipantSchema, {
      participantUid: CLI_PARITY_EXECUTOR_PARTICIPANT_UID,
      kind: ParticipantKind.HUMAN,
      displayName: "CLI Supervised Executor",
      principalUid: CLI_PARITY_EXECUTOR_PRINCIPAL_UID,
      createdAt: transportTestTimestamp(),
    }),
    authenticationKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(publicDer.subarray(publicDer.length - 32)),
    }),
  };
}

export interface TransportTestFixtureOptions {
  readonly maxFrameBytes?: number;
  readonly maxInflightRequests?: number;
  readonly maxQueueEvents?: number;
  readonly maxQueueBytes?: bigint;
  readonly databasePath?: string;
  readonly executionCancellation?: HostExecutionCancellationController;
  readonly principalPrivateKey?: KeyObject;
  /** Gate 3a/CLI acceptance only: the production Host intentionally fences this runtime. */
  readonly enableIncompleteAskRuntime?: boolean;
  /** CLI parity acceptance only: advertises the production Work/Bridge/Board and Budget slices. */
  readonly enableCliParityRuntime?: boolean;
  /** Test-only: advertises the durable explicit-route Voice core. */
  readonly enableVoiceRuntime?: boolean;
  /**
   * Gate 3A only: the Router's public Agent-Turn AnswerAsk runtime. Hosted
   * agents build a coordinator per execution, so the stable slot the Router is
   * configured with is a registry those coordinators join while they run.
   */
  readonly askAnswerController?: HostRouterConfiguration["askAnswerController"];
  /**
   * Overrides uid minting. The default per-prefix counter is deterministic but
   * restart-unsafe: it restarts at the same value against a persistent
   * database, so a long-lived Host must inject a globally unique allocator.
   */
  readonly uid?: HostRouterConfiguration["uid"];
}

export interface TransportTestFixture {
  readonly router: DurableHostRouter;
  readonly configuration: HostRouterConfiguration;
  readonly repository: DurableSpaceLedgerRepository;
  readonly privateKey: KeyObject;
  readonly clientPrivateKey: KeyObject;
  readonly clientPublicKey: PublicSigningKey;
  readonly clientUid: string;
  readonly directory?: string;
  cleanup(): void;
}

export function createTransportTestFixture(
  options: TransportTestFixtureOptions = {},
): TransportTestFixture {
  const maxFrameBytes = options.maxFrameBytes ?? 1_048_576;
  const pair = options.principalPrivateKey === undefined
    ? generateKeyPairSync("ed25519")
    : {
      privateKey: options.principalPrivateKey,
      publicKey: createPublicKey(options.principalPrivateKey.export({
        type: "pkcs8",
        format: "pem",
      })),
    };
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  const publicKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(der.subarray(der.length - 32)),
  });
  const principal = create(PrincipalSchema, {
    principalUid: transportTestUid("pri", 1),
    kind: PrincipalKind.HUMAN,
    displayName: "Transport Test Owner",
    localOwner: true,
  });
  const participant = create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 2),
    kind: ParticipantKind.HUMAN,
    displayName: "Transport Test Owner",
    principalUid: principal.principalUid,
    createdAt: transportTestTimestamp(),
  });
  const record: TrustedPrincipalRecord = {
    principal,
    participant,
    authenticationKey: publicKey,
  };
  const parityExecutorRecord = options.enableCliParityRuntime === true
    ? cliParityExecutorRecord()
    : undefined;
  const clientPair = generateKeyPairSync("ed25519");
  const clientDer = clientPair.publicKey.export({ type: "spki", format: "der" });
  const clientUid = transportTestUid("clt", 4);
  const clientRecord: TrustedClientRecord = {
    clientUid,
    principalUid: principal.principalUid,
    authenticationKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(clientDer.subarray(clientDer.length - 32)),
    }),
    revoked: false,
  };
  const fingerprint = Buffer.from(publicSigningKeyFingerprint(publicKey)).toString("hex");
  const trustStore: HostTrustStore = {
    principalByAuthenticationFingerprint: (candidate) => {
      if (candidate === fingerprint) return record;
      if (parityExecutorRecord === undefined) return undefined;
      const executorFingerprint = Buffer.from(
        publicSigningKeyFingerprint(parityExecutorRecord.authenticationKey),
      ).toString("hex");
      return candidate === executorFingerprint ? parityExecutorRecord : undefined;
    },
    client: (candidate) => candidate === clientUid ? clientRecord : undefined,
  };
  const authorization: HostAuthorizationPolicy = {
    grantCapability: () => true,
    authorize: () => ({ allowed: true }),
  };
  const directory = options.databasePath === undefined
    ? mkdtempSync(join(tmpdir(), "spaceskit-transport-"))
    : undefined;
  const databasePath = options.databasePath ?? join(directory!, "host.sqlite3");
  const hostUid = transportTestUid("host", 3);
  const workPromptCapabilities: DurableGrantPromptCapabilityPolicy[] = [{
    capability: "profile.work/1",
    description: "Run this supervised Work item",
    timeoutMs: 86_400_000,
    defaultValidForMs: 900_000,
    maximumValidForMs: 86_400_000,
    userPresenceRequiredLevelsByChoice: {},
  }, {
    capability: "core.grants/1",
    description: "Manage grants",
    timeoutMs: 86_400_000,
    defaultValidForMs: 900_000,
    maximumValidForMs: 86_400_000,
    userPresenceRequiredLevelsByChoice: {},
  }];
  const repository = new DurableSpaceLedgerRepository(databasePath, () => TRANSPORT_TEST_DATE, {
    ...(options.enableCliParityRuntime === true
      ? {
        boardEventMaxFrameBytes: maxFrameBytes,
        budgetAdmissionRuntimePolicy: {
          revisionSha256: new Uint8Array(32).fill(0x43),
          resolveTarget: () => ({
            harnessRef: "harness.cli-parity",
            providerRef: "provider.cli-parity",
            modelRef: "model.cli-parity",
            finiteReservationCaps: create(UsageCapsSchema, { maximumTokenCount: 80n }),
          }),
        },
        workDispatchAuthorityPolicy: {
          revisionSha256: new Uint8Array(32).fill(0x58),
          authorize: () => ({
            authorityBindingSha256: new Uint8Array(32).fill(0xb8),
          }),
        },
        grantEvaluatorAuthority: {
          localOwnerPrincipalUid: principal.principalUid,
          securityProfile: create(SecurityProfileSchema, {
            profileRef: "sandboxed",
            displayName: "Sandboxed",
            sandboxRequired: true,
          }),
          capabilityRegistry: [
            {
              capability: "profile.work/1",
              grantable: true,
              levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE],
              scopeKinds: ["hostWide", "spaceUid"] as const,
              defaultDecision: GrantDecision.DENY,
            },
            {
              capability: "core.grants/1",
              grantable: true,
              levels: [GrantLevel.WRITE],
              scopeKinds: ["hostWide"] as const,
              defaultDecision: GrantDecision.DENY,
            },
          ],
        },
        grantPromptPolicy: {
          capabilities: workPromptCapabilities,
          revisionSha256: grantPromptPolicyRevisionSha256(workPromptCapabilities),
        },
      }
      : {}),
  });
  if (options.enableCliParityRuntime === true) {
    const ownerUnsigned = {
      seq: 1,
      hostUid,
      principalUid: principal.principalUid,
      principal,
      localOwner: true,
      disabledAt: undefined,
      kind: "created" as const,
      previousDigestSha256: new Uint8Array(32),
      committedAt: TRANSPORT_TEST_DATE,
    };
    const ownerChange = {
      ...ownerUnsigned,
      rowDigestSha256: principalAuthorizationChangeDigestSha256(ownerUnsigned),
    };
    const executorUnsigned = {
      seq: 2,
      hostUid,
      principalUid: parityExecutorRecord!.principal.principalUid,
      principal: parityExecutorRecord!.principal,
      localOwner: false,
      disabledAt: undefined,
      kind: "created" as const,
      previousDigestSha256: ownerChange.rowDigestSha256,
      committedAt: new Date(TRANSPORT_TEST_DATE.getTime() + 1),
    };
    repository.activatePrincipalAuthorizationMirror(
      repository.applyPrincipalAuthorizationChanges([
        ownerChange,
        {
          ...executorUnsigned,
          rowDigestSha256: principalAuthorizationChangeDigestSha256(executorUnsigned),
        },
      ])!,
    );
  }
  const askLimits = repository.askStorageLimits();
  const voiceLimits = repository.voiceStorageLimits();
  const askController = options.enableIncompleteAskRuntime
    ? new DurableWireAskController(repository)
    : undefined;
  const bridgeStorage = options.enableCliParityRuntime === true
    ? cliParityBridgeStorage(databasePath, repository, maxFrameBytes)
    : undefined;
  const counters = new Map<string, number>();
  const cursorKey = new Uint8Array(32).fill(0x5c);
  const budgetControllerParticipantUid = transportTestUid("prt", 7_100);
  const allocateUid: HostRouterConfiguration["uid"] = options.uid ?? ((prefix) => {
    const next = (counters.get(prefix) ?? 100) + 1;
    counters.set(prefix, next);
    return transportTestUid(prefix, next);
  });
  const configuration: HostRouterConfiguration = {
    serverHello: create(ServerHelloSchema, {
      hostUid,
      hostDisplayName: "Atlas",
      minRevision: 1,
      maxRevision: 1,
      capabilities: [
        create(CapabilitySchema, {
          name: "core.conversation",
          version: 1,
          streams: [
            create(StreamCapabilitySchema, {
              kind: StreamKind.SPACE_LEDGER,
              deliveryClass: StreamDeliveryClass.LOSSLESS,
              retentionFloor: create(StreamRetentionFloorSchema, {
                mode: StreamRetentionMode.COMPLETE_HISTORY,
              }),
              maxQueueEvents: options.maxQueueEvents ?? 64,
              maxQueueBytes: options.maxQueueBytes ?? 1_048_576n,
            }),
          ],
          limits: { max_page_size: 100n },
        }),
        create(CapabilitySchema, {
          name: "core.attention",
          version: 1,
          streams: [
            create(StreamCapabilitySchema, {
              kind: StreamKind.ATTENTION,
              deliveryClass: StreamDeliveryClass.SNAPSHOT,
              retentionFloor: create(StreamRetentionFloorSchema, {
                mode: StreamRetentionMode.CURRENT_SNAPSHOT,
              }),
              maxQueueEvents: 1,
              maxQueueBytes: BigInt(maxFrameBytes),
            }),
          ],
          limits: {
            max_attention_agents: 64n,
            max_attention_agent_activities: 64n,
            max_attention_humans: 64n,
            max_attention_threads: 64n,
            max_attention_read_cursors: 64n,
            max_attention_recent_results: 64n,
          },
        }),
        create(CapabilitySchema, {
          name: "core.memory",
          version: 1,
          streams: [
            create(StreamCapabilitySchema, {
              kind: StreamKind.MEMORY_EVENTS,
              deliveryClass: StreamDeliveryClass.LOSSLESS,
              retentionFloor: create(StreamRetentionFloorSchema, {
                mode: StreamRetentionMode.COMPLETE_HISTORY,
              }),
              maxQueueEvents: options.maxQueueEvents ?? 64,
              maxQueueBytes: options.maxQueueBytes ?? 1_048_576n,
            }),
          ],
          limits: {
            max_page_size: 100n,
            max_memory_entry_bytes: 65_536n,
          },
        }),
        create(CapabilitySchema, {
          name: "core.artifacts",
          version: 1,
          limits: { max_page_size: 100n },
        }),
        create(CapabilitySchema, {
          name: "core.transfer",
          version: 1,
          streams: [
            create(StreamCapabilitySchema, {
              kind: StreamKind.TRANSFER,
              deliveryClass: StreamDeliveryClass.LOSSLESS,
              retentionFloor: create(StreamRetentionFloorSchema, {
                mode: StreamRetentionMode.BOUNDED,
                minimumAge: create(DurationSchema, { seconds: 900n }),
              }),
              maxQueueEvents: options.maxQueueEvents ?? 64,
              maxQueueBytes: options.maxQueueBytes ?? 1_048_576n,
            }),
          ],
        }),
        create(CapabilitySchema, { name: "transport.binary", version: 1 }),
        create(CapabilitySchema, { name: "core.health", version: 1 }),
        create(CapabilitySchema, {
          name: "profile.usage",
          version: 1,
          limits: {
            max_usage_page_size: 100n,
            max_usage_report_bytes: 1_048_576n,
          },
        }),
        ...(options.enableIncompleteAskRuntime
          ? [create(CapabilitySchema, {
            name: "core.asks",
            version: 1,
            limits: {
              max_pending_asks_per_space: BigInt(askLimits.maxPendingAsksPerSpace),
              max_pending_asks_host_wide: BigInt(askLimits.maxPendingAsksHostWide),
              max_ask_page_size: BigInt(askLimits.maxAskPageSize),
            },
          })]
          : []),
        ...(options.enableVoiceRuntime === true
          ? [create(CapabilitySchema, {
            name: "profile.voice",
            version: 1,
            limits: {
              max_capture_duration_ms: BigInt(
                voiceLimits.maxCaptureDurationMilliseconds,
              ),
              max_raw_audio_bytes: BigInt(voiceLimits.maxRawAudioBytes),
              max_offline_audio_retention_ms: BigInt(
                voiceLimits.maxOfflineAudioRetentionMilliseconds,
              ),
              max_final_transcript_bytes: BigInt(
                voiceLimits.maxFinalTranscriptBytes,
              ),
              max_route_candidate_count: BigInt(
                voiceLimits.maxRouteCandidateCount,
              ),
              max_spoken_text_scalar_count: BigInt(
                voiceLimits.maxSpokenTextScalarCount,
              ),
              max_streamed_audio_bytes: BigInt(
                voiceLimits.maxStreamedAudioBytes,
              ),
              max_streamed_audio_duration_ms: BigInt(
                voiceLimits.maxStreamedAudioDurationMilliseconds,
              ),
            },
          })]
          : []),
        ...(options.enableCliParityRuntime === true
          ? [
            create(CapabilitySchema, {
              name: "core.budgets",
              version: 1,
              limits: {
                max_budget_page_size: BigInt(repository.budgetStorageLimits().maxBudgetPageSize),
                max_budgets_per_host: BigInt(repository.budgetStorageLimits().maxBudgetsPerHost),
                max_budgets_per_space: BigInt(repository.budgetStorageLimits().maxBudgetsPerSpace),
                max_warning_threshold_count: BigInt(repository.budgetStorageLimits().maxWarningThresholdCount),
              },
            }),
            create(CapabilitySchema, {
              name: "profile.work",
              version: 1,
              streams: [create(StreamCapabilitySchema, {
                kind: StreamKind.BOARD_EVENTS,
                deliveryClass: StreamDeliveryClass.LOSSLESS,
                retentionFloor: create(StreamRetentionFloorSchema, {
                  mode: StreamRetentionMode.COMPLETE_HISTORY,
                }),
                maxQueueEvents: options.maxQueueEvents ?? 64,
                maxQueueBytes: options.maxQueueBytes ?? BigInt(maxFrameBytes),
              })],
              limits: {
                max_page_size: BigInt(repository.workStorageLimits().maxPageSize),
                max_work_items_per_space: BigInt(repository.workStorageLimits().maxWorkItemsPerSpace),
                max_active_attempts_per_space: BigInt(repository.workStorageLimits().maxActiveAttemptsPerSpace),
                max_schedules_per_space: BigInt(repository.workStorageLimits().maxSchedulesPerSpace),
                max_command_timeout_ms: BigInt(repository.workStorageLimits().maxCommandTimeoutMilliseconds),
                max_verification_commands: BigInt(repository.workStorageLimits().maxVerificationCommands),
                max_command_result_bytes: BigInt(repository.workStorageLimits().maxCommandResultBytes),
                max_missed_run_grace_ms: BigInt(repository.workStorageLimits().maxMissedRunGraceMilliseconds),
              },
            }),
            create(CapabilitySchema, {
              name: "profile.bridges",
              version: 1,
              limits: {
                max_page_size: 100n,
                max_bridges_per_space: 32n,
                max_bridge_filter_values: 32n,
                max_bridge_payload_bytes: 1n,
                max_command_timeout_ms: 60_000n,
                bridge_backoff_initial_ms: 1_000n,
                bridge_backoff_max_ms: 60_000n,
              },
            }),
          ]
          : []),
      ],
      limits: create(LimitsSchema, {
        maxFrameBytes,
        pingInterval: create(DurationSchema, { seconds: 30n }),
        handshakeDeadline: create(DurationSchema, { seconds: 10n }),
        maxInflightRequests: options.maxInflightRequests ?? 16,
        maxSubscriptions: 16,
      }),
      authSigningAlgorithms: [SigningAlgorithm.ED25519],
      hostSigningKey: publicKey,
    }),
    repository,
    ...(askController === undefined ? {} : { askMutationController: askController }),
    ...(options.askAnswerController === undefined
      ? {}
      : { askAnswerController: options.askAnswerController }),
    ...(options.enableVoiceRuntime === true
      ? {
        voiceRoutingControllerParticipantUid:
          VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
      }
      : {}),
    ...(options.enableCliParityRuntime === true
      ? {
        budgetControllerParticipantUid,
        budgetUpdateController: {
          budgetConsumedLeaseSupersessionControl() {
            throw new Error("CLI parity fixture has no consumed execution leases");
          },
          adoptBudgetConsumedLeaseSupersession() {},
          async interruptBudgetConsumedLeaseSupersession() {},
        },
        bridgeService: new BridgeRpcService(bridgeStorage!),
        grantAskAnswerController: {
          answerGrantAsk(request, actor, allocateGrantUid) {
            return repository.answerGrantAskIdempotent(
              request,
              allocateGrantUid(),
              actor.principalUid,
              actor.participantUid,
              actor.clientUid,
              undefined,
              TRANSPORT_TEST_DATE,
            );
          },
        },
        workService: new WorkRpcService({
          repository,
          cursorKey,
          maximumFrameBytes: maxFrameBytes,
          uid: allocateUid,
          clock: () => TRANSPORT_TEST_DATE,
          budgetControllerParticipantUid,
        }),
      }
      : {}),
    ...(options.executionCancellation === undefined
      ? {}
      : { executionCancellation: options.executionCancellation }),
    trustStore,
    authorization,
    challenge: () => new Uint8Array(32).fill(0xa5),
    cursorKey,
    uid: allocateUid,
    clock: () => TRANSPORT_TEST_DATE,
    healthProvider: {
      configuredSubsystems: ["host.store", "host.transport"],
      snapshot: () => [
        { subsystemRef: "host.store", state: HealthState.HEALTHY },
        { subsystemRef: "host.transport", state: HealthState.HEALTHY },
      ],
    },
  };
  return {
    router: options.enableIncompleteAskRuntime
      ? createIncompleteAskRouterForTesting(configuration)
      : new DurableHostRouter(configuration),
    configuration,
    repository,
    privateKey: pair.privateKey,
    clientPrivateKey: clientPair.privateKey,
    clientPublicKey: clientRecord.authenticationKey,
    clientUid,
    ...(directory === undefined ? {} : { directory }),
    cleanup() {
      bridgeStorage?.close();
      repository.close();
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function cliParityBridgeStorage(
  databasePath: string,
  repository: DurableSpaceLedgerRepository,
  maximumFrameBytes: number,
): DurableBridgeService {
  const storage = new DurableBridgeService(`${databasePath}.bridges`, {
    source: new DurableLedgerBridgeEventSource(repository),
    authority: {
      authorize() {},
      executionIdentity: () => ({
        principalUid: transportTestUid("pri", 7_101),
        participantUid: transportTestUid("prt", 7_102),
      }),
      requireActiveAutonomy() {},
    },
    allocateBridgeUid: (() => {
      let next = 7_200;
      return () => transportTestUid("brg", next++);
    })(),
    cursorKey: new Uint8Array(32).fill(0x44),
    leaseIssuer: { issue: () => { throw new Error("oversize CLI parity delivery must not issue a lease"); } },
    lifecycleEvents: new DurableLedgerBridgeLifecycleEventSink(repository),
    clock: () => TRANSPORT_TEST_DATE,
    limits: {
      maxPageSize: 100,
      maxBridgesPerSpace: 32,
      maxFilterValues: 32,
      maxPayloadBytes: 1,
      maxCommandTimeoutMs: 60_000,
      backoffInitialMs: 1_000,
      backoffMaxMs: 60_000,
    },
  });
  const attemptedDeliveries = new Set<string>();
  storage.observeMutations((bridgeUid) => queueMicrotask(() => {
    if (attemptedDeliveries.has(bridgeUid)) return;
    attemptedDeliveries.add(bridgeUid);
    const prepared = storage.prepareDelivery(bridgeUid);
    if (prepared.case === "failed") storage.recordPreparationFailure(prepared.bridge, prepared.seq);
  }));
  if (maximumFrameBytes <= 0) throw new TypeError("maximum frame bytes must be positive");
  return storage;
}

export function signedTransportClientHello(
  serverHello: ServerHello,
  privateKey: KeyObject,
  client?: {
    readonly clientUid: string;
    readonly privateKey: KeyObject;
    readonly publicKey: PublicSigningKey;
  },
  options: {
    readonly includeBinary?: boolean;
    readonly includeAsks?: boolean;
    readonly includeVoice?: boolean;
    readonly principalPublicKey?: PublicSigningKey;
  } = {},
): ClientHello {
  const clientHello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, {
      clientType: "spaces-cli",
      clientVersion: "transport-test",
    }),
    requestedCapabilities: [
      create(CapabilityRequestSchema, { name: "core.conversation", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.attention", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.memory", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.artifacts", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.transfer", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.health", version: 1 }),
      create(CapabilityRequestSchema, { name: "profile.usage", version: 1 }),
      ...(options.includeAsks === true
        ? [create(CapabilityRequestSchema, { name: "core.asks", version: 1 })]
        : []),
      ...(options.includeVoice === true
        ? [create(CapabilityRequestSchema, {
          name: "profile.voice",
          version: 1,
        })]
        : []),
      ...(options.includeBinary === false
        ? []
        : [create(CapabilityRequestSchema, { name: "transport.binary", version: 1 })]),
    ],
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, {
          principalKey: options.principalPublicKey ?? serverHello.hostSigningKey,
          ...(client === undefined
            ? {}
            : { clientUid: client.clientUid, clientKey: client.publicKey }),
        }),
      },
    }),
  });
  const transcript = create(SessionAuthTranscriptSchema, { serverHello, clientHello });
  const signature = sign(
    null,
    sessionAuthSigningMaterial(transcript).signingPayload,
    privateKey,
  );
  const credential = clientHello.auth?.credential;
  if (credential?.case !== "keyProof") throw new Error("test ClientHello lacks KeyProof");
  credential.value.signature = new Uint8Array(signature);
  if (client !== undefined) {
    credential.value.clientSignature = new Uint8Array(sign(
      null,
      sessionAuthSigningMaterial(transcript).signingPayload,
      client.privateKey,
    ));
  }
  return clientHello;
}
