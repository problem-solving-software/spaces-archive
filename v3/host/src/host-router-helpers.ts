import {
  afterEach,
  expect,
} from "bun:test";

import {
  generateKeyPairSync,
  sign,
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
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  type ContentPart,
  AnnotationKind,
  ContentPartSchema,
  DispatchStatusChangedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  GrantDecision,
  GrantLevel as GrantLevelValue,
  SecurityProfileSchema,
  UsageCapsSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadStatus,
  TurnSchema,
  TurnCompletedSchema,
  TurnFailedSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateThreadRequestSchema,
  RegenerateTurnRequestSchema,
  SetAnnotationRequestSchema,
  SetReadCursorRequestSchema,
  ListReadCursorsRequestSchema,
  UpdateThreadRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ReportPresenceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
import {
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  HumanAttention,
  AttentionSnapshotSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceRequestSchema,
  DeleteSpaceRequestSchema,
  UpdateSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  ArchiveMemoryEntryRequestSchema,
  GetMemoryEntryRequestSchema,
  QueryMemoryRequestSchema,
  WriteMemoryEntryRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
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
  RequestSchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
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
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";

import {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
import {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";

import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";

import type {
  GrantRequest,
  GrantResult,
  HostAuthorizationPolicy,
  HostRouterConfiguration,
  DurableHostConnection,
  HostTrustStore,
  TrustedClientRecord,
  TrustedPrincipalRecord,
} from "./host-router.ts";

import {
  createIncompleteAskRouterForTesting,
  createIncompleteGrantRouterForTesting,
  createRecoveredHostRouter,
  defaultDeniedGrant,
  DurableHostRouter,
} from "./host-router.ts";

export const FIXED_DATE = new Date("2026-07-14T18:00:00.000Z");

export const directories: string[] = [];

export function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-router-"));
  directories.push(directory);
  return join(directory, "host.sqlite3");
}

export function uid(prefix: string, value: number): string {
  const counter = value.toString(16).padStart(3, "0").slice(-3);
  const suffix = value.toString(16).padStart(15, "0").slice(-15);
  return `${prefix}_018f0e7e2a0b7${counter}8${suffix}`;
}

export function timestamp(offset = 0n) {
  return create(TimestampSchema, {
    seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)) + offset,
  });
}

export function ed25519KeyPair() {
  const pair = generateKeyPairSync("ed25519");
  const der = pair.publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey: pair.privateKey,
    publicKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(der.subarray(der.length - 32)),
    }),
  };
}

export class TestAuthorization implements HostAuthorizationPolicy {
  readonly requests: GrantRequest[] = [];
  readonly deniedSpaceUids = new Set<string>();
  readonly deniedLevels = new Set<GrantRequest["level"]>();
  capabilityGranted = true;
  result: GrantResult = { allowed: true };

  grantCapability(): boolean {
    return this.capabilityGranted;
  }

  authorize(request: GrantRequest): GrantResult {
    this.requests.push(request);
    if (
      "spaceUid" in request.scope &&
      this.deniedSpaceUids.has(request.scope.spaceUid)
    ) return defaultDeniedGrant;
    if (this.deniedLevels.has(request.level)) return defaultDeniedGrant;
    return this.result;
  }
}

export function fixture(
  path = databasePath(),
  principalNumber = 1,
  clock: () => Date = () => FIXED_DATE,
  withBudgetRuntimePolicy = false,
  withGrantRuntime = false,
  withBoardFrame = false,
  withWorkDispatchAuthority = false,
) {
  const pair = ed25519KeyPair();
  const principal = create(PrincipalSchema, {
    principalUid: uid("pri", principalNumber),
    kind: PrincipalKind.HUMAN,
    displayName: "Local Owner",
    localOwner: true,
  });
  const participant = create(ParticipantSchema, {
    participantUid: uid("prt", principalNumber + 1),
    kind: ParticipantKind.HUMAN,
    displayName: "Local Owner",
    principalUid: principal.principalUid,
    createdAt: timestamp(),
  });
  const record: TrustedPrincipalRecord = {
    principal,
    participant,
    authenticationKey: pair.publicKey,
  };
  const fingerprint = Buffer.from(
    publicSigningKeyFingerprint(pair.publicKey),
  ).toString("hex");
  const clients = new Map<string, TrustedClientRecord>();
  const trustStore: HostTrustStore = {
    principalByAuthenticationFingerprint: (candidate) =>
      candidate === fingerprint ? record : undefined,
    client: (clientUid) => clients.get(clientUid),
  };
  const authorization = new TestAuthorization();
  const repository = new DurableSpaceLedgerRepository(
    path,
    clock,
    {
      autonomyHostUid: uid("host", 3),
      grantAuditEventMaxFrameBytes: 1_048_576,
      ...(withBoardFrame ? { boardEventMaxFrameBytes: 1_048_576 } : {}),
      ...(withWorkDispatchAuthority
        ? {
          workDispatchAuthorityPolicy: {
            revisionSha256: new Uint8Array(32).fill(0x58),
            authorize: () => ({
              authorityBindingSha256: new Uint8Array(32).fill(0xb8),
            }),
          },
        }
        : {}),
      ...(withGrantRuntime
        ? {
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
                levels: [
                  GrantLevelValue.READ,
                  GrantLevelValue.WRITE,
                  GrantLevelValue.EXECUTE,
                ],
                scopeKinds: ["hostWide", "spaceUid"] as const,
                defaultDecision: GrantDecision.DENY as const,
              },
              {
                capability: "test.grant/1",
                grantable: true,
                levels: [GrantLevelValue.READ],
                scopeKinds: ["hostWide"] as const,
                defaultDecision: GrantDecision.DENY as const,
              },
              {
                capability: "core.grants/1",
                grantable: true,
                levels: [GrantLevelValue.WRITE],
                scopeKinds: ["hostWide"] as const,
                defaultDecision: GrantDecision.DENY as const,
              },
            ],
          },
        }
        : {}),
      ...(withBudgetRuntimePolicy
        ? {
          budgetAdmissionRuntimePolicy: {
            revisionSha256: new Uint8Array(32).fill(0x31),
            resolveTarget: () => ({
              harnessRef: "harness.test",
              providerRef: "provider.test",
              modelRef: "model.test",
              finiteReservationCaps: create(UsageCapsSchema, {
                maximumTokenCount: 80n,
              }),
            }),
          },
        }
        : {}),
    },
  );
  if (withGrantRuntime) {
    const unsigned = {
      seq: 1,
      hostUid: uid("host", 3),
      principalUid: principal.principalUid,
      principal,
      localOwner: true,
      kind: "created" as const,
      disabledAt: undefined,
      previousDigestSha256: new Uint8Array(32),
      committedAt: FIXED_DATE,
    };
    repository.activatePrincipalAuthorizationMirror(
      repository.applyPrincipalAuthorizationChanges([{
        ...unsigned,
        rowDigestSha256:
          principalAuthorizationChangeDigestSha256(unsigned),
      }])!,
    );
  }
  const counters = new Map<string, number>();
  const configuration: HostRouterConfiguration = {
    serverHello: create(ServerHelloSchema, {
      hostUid: uid("host", 3),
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
              maxQueueEvents: 64,
              maxQueueBytes: 1_048_576n,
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
              maxQueueBytes: 1_048_576n,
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
              maxQueueEvents: 64,
              maxQueueBytes: 1_048_576n,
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
              maxQueueEvents: 64,
              maxQueueBytes: 1_048_576n,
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
      ],
      limits: create(LimitsSchema, {
        maxFrameBytes: 1_048_576,
        pingInterval: create(DurationSchema, { seconds: 30n }),
        handshakeDeadline: create(DurationSchema, { seconds: 10n }),
        maxInflightRequests: 16,
        maxSubscriptions: 16,
      }),
      authSigningAlgorithms: [SigningAlgorithm.ED25519],
      hostSigningKey: pair.publicKey,
    }),
    repository,
    trustStore,
    authorization,
    challenge: () => new Uint8Array(32).fill(0xa5),
    cursorKey: new Uint8Array(32).fill(0x5c),
    ...(withBudgetRuntimePolicy
      ? {
        budgetControllerParticipantUid: uid("prt", 900),
        budgetUpdateController: {
          budgetConsumedLeaseSupersessionControl() {
            throw new Error("no live consumed execution in this fixture");
          },
          adoptBudgetConsumedLeaseSupersession() {
            throw new Error("no live consumed execution in this fixture");
          },
          async interruptBudgetConsumedLeaseSupersession() {
            throw new Error("no live consumed execution in this fixture");
          },
        },
      }
      : {}),
    uid: (prefix) => {
      const next = (counters.get(prefix) ?? 100) + 1;
      counters.set(prefix, next);
      return uid(prefix, next);
    },
    clock: () => FIXED_DATE,
    healthProvider: {
      configuredSubsystems: ["host.store", "host.transport"],
      snapshot: () => [
        { subsystemRef: "host.store", state: HealthState.HEALTHY },
        { subsystemRef: "host.transport", state: HealthState.HEALTHY },
      ],
    },
  };
  return {
    authorization,
    clients,
    configuration,
    pair,
    principal,
    participant,
    repository,
  };
}

export function enableBudgetCapability(
  values: ReturnType<typeof fixture>,
): void {
  const limits = values.repository.budgetStorageLimits();
  values.configuration.serverHello.capabilities.push(
    create(CapabilitySchema, {
      name: "core.budgets",
      version: 1,
      limits: {
        max_budgets_per_host: BigInt(limits.maxBudgetsPerHost),
        max_budgets_per_space: BigInt(limits.maxBudgetsPerSpace),
        max_warning_threshold_count:
          BigInt(limits.maxWarningThresholdCount),
        max_budget_page_size: BigInt(limits.maxBudgetPageSize),
      },
    }),
  );
}

export function enableAskCapability(
  values: ReturnType<typeof fixture>,
): void {
  values.configuration.serverHello.capabilities.push(
    create(CapabilitySchema, {
      name: "core.asks",
      version: 1,
      limits: {
        max_ask_page_size: 100n,
        max_pending_asks_host_wide: 100n,
        max_pending_asks_per_space: 100n,
      },
    }),
  );
}

export function completeAskRuntime(
  configuration: HostRouterConfiguration,
): HostRouterConfiguration {
  return {
    ...configuration,
    ...recoveredAskOwners(configuration),
  };
}

export function recoveredAskOwners(
  configuration: HostRouterConfiguration,
): Pick<
  HostRouterConfiguration,
  | "askMutationController"
  | "askAnswerController"
  | "budgetUpdateController"
  | "grantAskAnswerController"
  | "grantCreationController"
  | "grantExpiryController"
  | "grantRevocationController"
  | "autonomySessionRevocationController"
  | "principalReadController"
> {
  const workerCoordinator = new HostWorkerExecutionCoordinator(
    configuration.repository,
    {
      start() {
        throw new Error("Agent-Turn Ask relay was not expected in this proof");
      },
      advance() {
        throw new Error("Agent-Turn Ask relay was not expected in this proof");
      },
      interrupt() {
        throw new Error("Agent-Turn Ask relay was not expected in this proof");
      },
      finish() {
        throw new Error("Agent-Turn Ask relay was not expected in this proof");
      },
      abort() {
        throw new Error("Agent-Turn Ask relay was not expected in this proof");
      },
    },
    {
      agentTurnAskRuntime: createAgentTurnAskRuntime(
        () => configuration.uid("ask"),
      ),
    },
  );
  const principalCoordinator = new DurablePrincipalAuthorizationCoordinator(
    configuration.trustStore as DurableHostSecurityStore,
    configuration.repository,
  );
  return {
    askMutationController: new DurableWireAskController(
      configuration.repository,
    ),
    askAnswerController: workerCoordinator,
    budgetUpdateController: workerCoordinator,
    grantAskAnswerController: principalCoordinator,
    grantCreationController: principalCoordinator,
    grantExpiryController: workerCoordinator,
    grantRevocationController: workerCoordinator,
    autonomySessionRevocationController: workerCoordinator,
    principalReadController: principalCoordinator,
  };
}

export function enableGrantCapability(
  values: ReturnType<typeof fixture>,
): void {
  values.configuration.serverHello.capabilities.push(
    create(CapabilitySchema, {
      name: "core.grants",
      version: 1,
      limits: {
        max_grant_page_size: 1_000n,
      },
      streams: [
        create(StreamCapabilitySchema, {
          kind: StreamKind.GRANT_AUDIT,
          deliveryClass: StreamDeliveryClass.LOSSLESS,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.COMPLETE_HISTORY,
          }),
          maxQueueEvents: 64,
          maxQueueBytes: 1_048_576n,
        }),
      ],
    }),
  );
}

export function authenticate(
  configuration: HostRouterConfiguration,
  privateKey: ReturnType<typeof ed25519KeyPair>["privateKey"],
) {
  const offersIncompleteAskRuntime =
    configuration.serverHello.capabilities.some((capability) =>
      capability.name === "core.asks" && capability.version === 1
    );
  const offersIncompleteGrantRuntime =
    configuration.serverHello.capabilities.some((capability) =>
      capability.name === "core.grants" && capability.version === 1
    );
  const connection = (
    offersIncompleteAskRuntime &&
      (
        configuration.askMutationController === undefined ||
        configuration.askAnswerController === undefined ||
        configuration.grantAskAnswerController === undefined ||
        configuration.grantCreationController === undefined ||
        configuration.grantExpiryController === undefined
      )
      ? createIncompleteAskRouterForTesting(configuration)
      : offersIncompleteGrantRuntime
      ? createIncompleteGrantRouterForTesting(configuration)
      : offersIncompleteAskRuntime
      ? createRecoveredHostRouter(configuration)
      : new DurableHostRouter(configuration)
  ).openConnection("loopback");
  const clientHello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, {
      clientType: "spaces-cli",
      clientVersion: "test",
    }),
    requestedCapabilities: [
      create(CapabilityRequestSchema, {
        name: "core.conversation",
        version: 1,
      }),
      create(CapabilityRequestSchema, {
        name: "core.attention",
        version: 1,
      }),
      create(CapabilityRequestSchema, { name: "core.memory", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.artifacts", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.transfer", version: 1 }),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "core.bundles" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "core.bundles", version: 1 })] : []),
      create(CapabilityRequestSchema, { name: "transport.binary", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.health", version: 1 }),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "profile.usage" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "profile.usage", version: 1 })] : []),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "profile.bridges" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "profile.bridges", version: 1 })] : []),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "profile.work" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "profile.work", version: 1 })] : []),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "core.budgets" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "core.budgets", version: 1 })] : []),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "core.asks" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "core.asks", version: 1 })] : []),
      ...(configuration.serverHello.capabilities.some((capability) =>
        capability.name === "core.grants" && capability.version === 1
      ) ? [create(CapabilityRequestSchema, { name: "core.grants", version: 1 })] : []),
    ],
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, {
          principalKey: configuration.serverHello.hostSigningKey,
        }),
      },
    }),
  });
  const transcript = create(SessionAuthTranscriptSchema, {
    serverHello: connection.serverHello(),
    clientHello,
  });
  const signature = sign(
    null,
    sessionAuthSigningMaterial(transcript).signingPayload,
    privateKey,
  );
  const credential = clientHello.auth!.credential;
  if (credential.case !== "keyProof") throw new Error("missing KeyProof");
  credential.value.signature = new Uint8Array(signature);
  const result = connection.acceptClientHello(clientHello);
  if (!("welcome" in result)) throw new Error(`authentication failed: ${result.error.code}`);
  return { connection, welcome: result.welcome };
}

export function authenticateWithClient(
  router: DurableHostRouter,
  configuration: HostRouterConfiguration,
  principalPrivateKey: ReturnType<typeof ed25519KeyPair>["privateKey"],
  clientUid: string,
  clientPair: ReturnType<typeof ed25519KeyPair>,
) {
  const connection = router.openConnection("non-loopback");
  const clientHello = create(ClientHelloSchema, {
    revision: 1,
    client: create(ClientInfoSchema, {
      clientType: "spaces-ios",
      clientVersion: "test",
    }),
    requestedCapabilities: [
      create(CapabilityRequestSchema, { name: "core.conversation", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.attention", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.memory", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.artifacts", version: 1 }),
      create(CapabilityRequestSchema, { name: "core.transfer", version: 1 }),
      create(CapabilityRequestSchema, { name: "transport.binary", version: 1 }),
    ],
    auth: create(AuthCredentialSchema, {
      credential: {
        case: "keyProof",
        value: create(KeyProofSchema, {
          principalKey: configuration.serverHello.hostSigningKey,
          clientUid,
          clientKey: clientPair.publicKey,
        }),
      },
    }),
  });
  const transcript = create(SessionAuthTranscriptSchema, {
    serverHello: connection.serverHello(),
    clientHello,
  });
  const signingPayload = sessionAuthSigningMaterial(transcript).signingPayload;
  const credential = clientHello.auth!.credential;
  if (credential.case !== "keyProof") throw new Error("missing KeyProof");
  credential.value.signature = new Uint8Array(sign(null, signingPayload, principalPrivateKey));
  credential.value.clientSignature = new Uint8Array(sign(
    null,
    signingPayload,
    clientPair.privateKey,
  ));
  const result = connection.acceptClientHello(clientHello);
  if (!("welcome" in result)) throw new Error(`authentication failed: ${result.error.code}`);
  return { connection, welcome: result.welcome };
}

export function request<Desc extends Parameters<typeof anyPack>[0]>(
  requestUid: string,
  method: string,
  schema: Desc,
  payload: Parameters<typeof anyPack<Desc>>[1],
) {
  return create(RequestSchema, {
    requestUid,
    method,
    payload: anyPack(schema, payload),
  });
}

export function deferredValue<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accepted, rejected) => {
    resolve = accepted;
    reject = rejected;
  });
  return { promise, resolve, reject };
}

export function workerExchangeRequest(
  request: MessageShape<typeof WorkerLeaseExchangeRequestSchema>["request"],
): Uint8Array {
  return canonicalProtoBytes(
    WorkerLeaseExchangeRequestSchema,
    create(WorkerLeaseExchangeRequestSchema, { request }),
  );
}

export function createSpaceRequest(requestUid: string, key = "create-alpha", name = "Alpha") {
  return request(
    requestUid,
    "spaces.v1.SpaceService.CreateSpace",
    CreateSpaceRequestSchema,
    create(CreateSpaceRequestSchema, { name, idempotencyKey: key }),
  );
}

export function admitHostedAgent(
  repository: DurableSpaceLedgerRepository,
  spaceUid: string,
  number: number,
) {
  const participant = create(ParticipantSchema, {
    participantUid: uid("prt", number),
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: `Debug Agent ${number}`,
    agentUid: uid("agt", number),
    principalUid: uid("pri", number),
    createdAt: timestamp(BigInt(number)),
  });
  repository.admitParticipant(spaceUid, participant);
  return participant;
}

export function createDispatchRequest(
  requestUid: string,
  spaceUid: string,
  threadUid: string,
  targets: readonly string[],
  key = "dispatch-alpha",
  parts: readonly ContentPart[] = [create(ContentPartSchema, {
    part: { case: "text", value: create(TextPartSchema, { text: "hello" }) },
  })],
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema,
    create(CreateDispatchRequestSchema, {
      spaceUid,
      threadUid,
      parts: parts.map((part) => clone(ContentPartSchema, part)),
      targetParticipantUids: [...targets],
      idempotencyKey: key,
    }),
  );
}

export function regenerateTurnRequest(
  requestUid: string,
  inputTurnUid: string,
  targets: readonly string[],
  key = "regenerate-alpha",
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.RegenerateTurn",
    RegenerateTurnRequestSchema,
    create(RegenerateTurnRequestSchema, {
      replyToTurnUid: inputTurnUid,
      targetParticipantUids: [...targets],
      idempotencyKey: key,
    }),
  );
}

export function setAnnotationRequest(
  requestUid: string,
  turnUid: string,
  kind: AnnotationKind,
  active: boolean,
  reaction?: string,
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema,
    create(SetAnnotationRequestSchema, {
      turnUid,
      kind,
      active,
      reaction,
    }),
  );
}

export function setReadCursorRequest(
  requestUid: string,
  spaceUid: string,
  threadUid: string,
  seenSeq: bigint,
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.SetReadCursor",
    SetReadCursorRequestSchema,
    create(SetReadCursorRequestSchema, { spaceUid, threadUid, seenSeq }),
  );
}

export function appendInducedTerminal(
  repository: DurableSpaceLedgerRepository,
  dispatch: MessageShape<typeof DispatchSchema>,
  status: DispatchStatus,
  completedAt: ReturnType<typeof timestamp>,
): EventEnvelope {
  const target = dispatch.targets[0]!;
  const queued = repository.findTurnView(target.turnUid)!.turn!;
  const started = clone(TurnSchema, queued);
  started.status = TurnStatus.RUNNING;
  started.startedAt = completedAt;
  repository.append(dispatch.spaceUid, {
    event: create(SpaceLedgerEventSchema, {
      event: { case: "turnStarted", value: create(TurnStartedSchema, { turn: started }) },
    }),
    participantUid: target.participantUid,
  });
  const dispatchStatusChanged = create(DispatchStatusChangedSchema, {
    dispatchUid: dispatch.dispatchUid,
    status,
    targets: dispatch.targets.map((candidate) => create(DispatchTargetSchema, {
      participantUid: candidate.participantUid,
      turnUid: candidate.turnUid,
      turnStatus: status === DispatchStatus.FAILED
        ? TurnStatus.FAILED
        : TurnStatus.COMPLETED,
    })),
    completedAt,
  });
  const event = status === DispatchStatus.FAILED
    ? create(SpaceLedgerEventSchema, {
      event: {
        case: "turnFailed",
        value: create(TurnFailedSchema, {
          turnUid: target.turnUid,
          error: create(ErrorSchema, {
            code: ErrorCode.INTERNAL,
            message: "test failure",
            retryable: false,
          }),
          completedAt,
          dispatchStatusChanged,
        }),
      },
    })
    : create(SpaceLedgerEventSchema, {
      event: {
        case: "turnCompleted",
        value: create(TurnCompletedSchema, {
          turnUid: target.turnUid,
          completedAt,
          dispatchStatusChanged,
        }),
      },
    });
  return repository.append(dispatch.spaceUid, {
    event,
    participantUid: target.participantUid,
  });
}

export function attentionSnapshot(
  connection: DurableHostConnection,
  hostUid: string,
  requestNumber: number,
): MessageShape<typeof AttentionSnapshotSchema> {
  const events: EventEnvelope[] = [];
  const detach = connection.attachEventSink((event) => {
    events.push(event);
    return true;
  });
  const subscribed = connection.handleRequest(request(
    uid("req", requestNumber),
    "spaces.v1.StreamControlService.Subscribe",
    SubscribeRequestSchema,
    create(SubscribeRequestSchema, {
      streams: [create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: StreamKind.ATTENTION,
          scopeUid: hostUid,
        }),
        start: { case: "fromNow", value: true },
      })],
    }),
  ));
  expect(subscribed.response.result.case).toBe("payload");
  subscribed.afterResponse?.();
  const snapshot = events[0]?.event.case === "attention"
    ? events[0].event.value
    : undefined;
  detach();
  if (snapshot === undefined) throw new Error("attention snapshot missing");
  return snapshot;
}

export function listReadCursorsRequest(
  requestUid: string,
  spaceUid: string,
  threadUid?: string,
  limit = 0,
  cursor?: string,
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.ListReadCursors",
    ListReadCursorsRequestSchema,
    create(ListReadCursorsRequestSchema, {
      spaceUid,
      limit,
      ...(threadUid === undefined ? {} : { threadUid }),
      ...(cursor === undefined ? {} : { cursor }),
    }),
  );
}

export function reportPresenceRequest(
  requestUid: string,
  attention: HumanAttention,
  focusedSpaceUid?: string,
  focusedThreadUid?: string,
) {
  return request(
    requestUid,
    "spaces.v1.AttentionService.ReportPresence",
    ReportPresenceRequestSchema,
    create(ReportPresenceRequestSchema, {
      attention,
      ...(focusedSpaceUid === undefined ? {} : { focusedSpaceUid }),
      ...(focusedThreadUid === undefined ? {} : { focusedThreadUid }),
    }),
  );
}

export function writeMemoryRequest(
  requestUid: string,
  spaceUid: string,
  text: string,
  key = "memory-alpha",
  options: {
    readonly kind?: MemoryEntryKind;
    readonly tags?: readonly string[];
    readonly slot?: string;
    readonly supersedesMemoryEntryUid?: string;
    readonly expiresAt?: ReturnType<typeof timestamp>;
  } = {},
) {
  return request(
    requestUid,
    "spaces.v1.MemoryService.WriteMemoryEntry",
    WriteMemoryEntryRequestSchema,
    create(WriteMemoryEntryRequestSchema, {
      spaceUid,
      kind: options.kind ?? MemoryEntryKind.NOTE,
      parts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text }) },
      })],
      tags: [...(options.tags ?? [])],
      idempotencyKey: key,
      ...(options.slot === undefined ? {} : { key: options.slot }),
      ...(options.supersedesMemoryEntryUid === undefined
        ? {}
        : { supersedesMemoryEntryUid: options.supersedesMemoryEntryUid }),
      ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
    }),
  );
}

export function queryMemoryRequest(
  requestUid: string,
  spaceUid: string,
  options: {
    readonly tags?: readonly string[];
    readonly keys?: readonly string[];
    readonly kinds?: readonly MemoryEntryKind[];
    readonly includeSuperseded?: boolean;
    readonly includeArchived?: boolean;
    readonly limit?: number;
    readonly cursor?: string;
  } = {},
) {
  return request(
    requestUid,
    "spaces.v1.MemoryService.QueryMemory",
    QueryMemoryRequestSchema,
    create(QueryMemoryRequestSchema, {
      spaceUid,
      tags: [...(options.tags ?? [])],
      keys: [...(options.keys ?? [])],
      kinds: [...(options.kinds ?? [])],
      includeSuperseded: options.includeSuperseded ?? false,
      includeArchived: options.includeArchived ?? false,
      limit: options.limit ?? 0,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    }),
  );
}

export function getMemoryRequest(requestUid: string, memoryEntryUid: string) {
  return request(
    requestUid,
    "spaces.v1.MemoryService.GetMemoryEntry",
    GetMemoryEntryRequestSchema,
    create(GetMemoryEntryRequestSchema, { memoryEntryUid }),
  );
}

export function archiveMemoryRequest(
  requestUid: string,
  memoryEntryUid: string,
  idempotencyKey = "archive-memory-alpha",
) {
  return request(
    requestUid,
    "spaces.v1.MemoryService.ArchiveMemoryEntry",
    ArchiveMemoryEntryRequestSchema,
    create(ArchiveMemoryEntryRequestSchema, { memoryEntryUid, idempotencyKey }),
  );
}

export function createThreadRequest(
  requestUid: string,
  spaceUid: string,
  title: string,
  key = "thread-alpha",
  originTurnUid?: string,
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.CreateThread",
    CreateThreadRequestSchema,
    create(CreateThreadRequestSchema, {
      spaceUid,
      title,
      idempotencyKey: key,
      originTurnUid,
    }),
  );
}

export function updateThreadRequest(
  requestUid: string,
  threadUid: string,
  update: { readonly title?: string; readonly status?: ThreadStatus },
) {
  return request(
    requestUid,
    "spaces.v1.ConversationService.UpdateThread",
    UpdateThreadRequestSchema,
    create(UpdateThreadRequestSchema, { threadUid, ...update }),
  );
}

export function updateSpaceRequest(
  requestUid: string,
  spaceUid: string,
  update: { readonly name?: string; readonly status?: SpaceStatus },
) {
  return request(
    requestUid,
    "spaces.v1.SpaceService.UpdateSpace",
    UpdateSpaceRequestSchema,
    create(UpdateSpaceRequestSchema, { spaceUid, ...update }),
  );
}

export function deleteSpaceRequest(
  requestUid: string,
  spaceUid: string,
  key = "delete-space",
) {
  return request(
    requestUid,
    "spaces.v1.SpaceService.DeleteSpace",
    DeleteSpaceRequestSchema,
    create(DeleteSpaceRequestSchema, { spaceUid, idempotencyKey: key }),
  );
}

export function successPayload(result: ReturnType<ReturnType<typeof authenticate>["connection"]["handleRequest"]>) {
  if (result.response.result.case !== "payload") {
    throw new Error(`expected payload, received ${result.response.result.case}`);
  }
  return result.response.result.value;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  createHash,
  generateKeyPairSync,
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
  toBinary,
} from "@bufbuild/protobuf";
export type {
  MessageShape,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
  DurationSchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  caseSpec04D3DispatchReplay,
  caseSpec04D10,
  caseSpec04D11,
} from "../../conformance/ts/coordination-surface-conformance.ts";
export {
  runScopedCoordinationCases,
} from "../../conformance/ts/scoped-coordination-conformance.ts";
export {
  type ContentPart,
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskAlreadyResolvedSchema,
  AskCancellationSchema,
  AskExpirySchema,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskResolvedEventSchema,
  AskResolutionSchema,
  AskAnswerSchema,
  AskSchema,
  AskState,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  BudgetDetailSchema,
  BudgetExceededSchema,
  ContentPartSchema,
  DispatchUsageCapsSchema,
  DispatchCreatedSchema,
  DispatchStatusChangedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponse_DenyCause,
  EvaluationDeniedSchema,
  GrantAuditEventSchema,
  GrantAuditKind,
  GrantAuditRecordSchema,
  GrantDecision,
  GrantApprovalSchema,
  GrantDenialSchema,
  GrantLevel as GrantLevelValue,
  GrantSchema,
  GrantScopeSchema,
  SecurityProfileSchema,
  UsageCapsSchema,
  SpaceLedgerEventSchema,
  TargetUsageCapsSchema,
  TextPartSchema,
  ToolUsePartSchema,
  ImagePartSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
  ThreadUpdatedSchema,
  TurnSchema,
  TurnCompletedSchema,
  TurnFailedSchema,
  TurnUsageSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionObligationsSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  CancelDispatchRequestSchema,
  CancelDispatchResponseSchema,
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  CreateThreadRequestSchema,
  CreateThreadResponseSchema,
  GetDispatchRequestSchema,
  GetDispatchResponseSchema,
  GetThreadRequestSchema,
  GetThreadResponseSchema,
  GetTurnRequestSchema,
  GetTurnResponseSchema,
  ListAnnotationsRequestSchema,
  ListAnnotationsResponseSchema,
  ListDispatchesRequestSchema,
  ListDispatchesResponseSchema,
  ListThreadsRequestSchema,
  ListThreadsResponseSchema,
  ListTurnsRequest_ListOrder,
  ListTurnsRequestSchema,
  ListTurnsResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  RegenerateTurnRequestSchema,
  RegenerateTurnResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
  ListReadCursorsRequestSchema,
  ListReadCursorsResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  ReportPresenceRequestSchema,
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
export {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnAskIntentSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  WorkerLeaseExchangeRequestSchema,
  RequestAgentTurnAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  AgentPresenceState,
  HumanAttention,
  AttentionSnapshotSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  CreateBridgeRequestSchema,
  CreateBridgeResponseSchema,
  CreateWorkItemRequestSchema,
  CreateWorkItemResponseSchema,
  GetBridgeRequestSchema,
  GetBridgeResponseSchema,
  GetWorkItemRequestSchema,
  GetWorkItemResponseSchema,
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  BoardEventSchema,
  BridgeState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  GetAskRequestSchema,
  GetAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  GetAutonomySessionRequestSchema,
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsRequestSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
  GetSecurityProfileRequestSchema,
  GetSecurityProfileResponseSchema,
  GetGrantRequestSchema,
  GetGrantResponseSchema,
  ListGrantsRequestSchema,
  ListGrantsResponseSchema,
  ListGrantAuditRequestSchema,
  ListGrantAuditResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  GetPrincipalRequestSchema,
  GetPrincipalResponseSchema,
  ListPrincipalsRequestSchema,
  ListPrincipalsResponseSchema,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
export {
  ArchiveBudgetRequestSchema,
  ArchiveBudgetResponseSchema,
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  GetBudgetRequestSchema,
  GetBudgetResponseSchema,
  GetUsageAttributionRequestSchema,
  GetUsageAttributionResponseSchema,
  GetUsageTotalsRequestSchema,
  GetUsageTotalsResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  ListUsageAttributionsRequestSchema,
  ListUsageAttributionsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowKind,
  BudgetWindowSchema,
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
  UsageQueryScopeSchema,
  UsageTotalsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  DeleteSpaceRequestSchema,
  DeleteSpaceResponseSchema,
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
  ListSpacesRequestSchema,
  ListSpacesResponseSchema,
  UpdateSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  AbortTransferRequestSchema,
  AbortTransferResponseSchema,
  ArchiveArtifactRequestSchema,
  ArchiveArtifactResponseSchema,
  BeginArtifactDownloadRequestSchema,
  BeginArtifactDownloadResponseSchema,
  BeginArtifactUploadRequestSchema,
  BeginArtifactUploadResponseSchema,
  CommitTransferRequestSchema,
  CommitTransferResponseSchema,
  CreateArtifactRequestSchema,
  CreateArtifactResponseSchema,
  GetArtifactRequestSchema,
  GetArtifactResponseSchema,
  GetStoreStatusRequestSchema,
  GetStoreStatusResponseSchema,
  GetTransferRequestSchema,
  GetTransferResponseSchema,
  ListArtifactsRequestSchema,
  ListArtifactsResponseSchema,
  SendChunkRequestSchema,
  SendChunkResponseSchema,
  ArchiveMemoryEntryRequestSchema,
  GetMemoryEntryRequestSchema,
  GetMemoryEntryResponseSchema,
  QueryMemoryRequestSchema,
  QueryMemoryResponseSchema,
  WriteMemoryEntryRequestSchema,
  WriteMemoryEntryResponseSchema,
  ExportSpaceRequestSchema,
  ExportSpaceResponseSchema,
  ImportSpaceRequestSchema,
  ImportSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
export {
  ArtifactKind,
  ContentEvictedSchema,
  IntegrityViolationSchema,
  MemoryEntryKind,
  MemoryEntryArchived_ArchiveReason,
  MemoryEntrySchema,
  QuotaExceededSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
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
  RequestSchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  publicSigningKeyFingerprint,
  sessionAuthSigningMaterial,
} from "../../sdk/ts/src/session-auth.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  type AutonomySessionPageQuery,
  type GrantAuditPageQuery,
  DurableAskCapacityError,
  DurableGrantAuditSnapshotUnavailableError,
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
export {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
export {
  createAgentTurnAskRuntime,
  HostWorkerExecutionError,
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
export {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
export {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
export {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
export type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
export {
  BridgeRpcService,
  DurableBridgeService,
} from "./bridge-service.ts";
export {
  WorkRpcService,
} from "./work-service.ts";
export type {
  GrantRequest,
  GrantResult,
  HostAuthorizationPolicy,
  HostAskAnswerController,
  HostGrantAskAnswerController,
  HostGrantCreationController,
  HostGrantRevocationController,
  HostAutonomySessionRevocationController,
  HostAskMutationController,
  HostHealthReading,
  HostHealthSubsystemRef,
  HostPrincipalReadController,
  HostRouterConfiguration,
  DurableHostConnection,
  HostTrustStore,
  TrustedClientRecord,
  TrustedPrincipalRecord,
} from "./host-router.ts";
export type {
  HostBundleCoordinator,
} from "./host-bundle-coordinator.ts";
export {
  createIncompleteAskRouterForTesting,
  createIncompleteGrantRouterForTesting,
  createRecoveredHostRouter,
  defaultDeniedGrant,
  DurableHostRouter,
  HostAskMutationUnavailableError,
} from "./host-router.ts";
