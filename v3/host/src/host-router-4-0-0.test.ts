import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GetDispatchRequestSchema,
  GetDispatchResponseSchema,
  GetThreadRequestSchema,
  GetThreadResponseSchema,
  GetTurnRequestSchema,
  GetTurnResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  ExportSpaceRequestSchema,
  ExportSpaceResponseSchema,
  ImportSpaceRequestSchema,
  ImportSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  AuthCredentialSchema,
  CapabilityRequestSchema,
  CapabilitySchema,
  ClientHelloSchema,
  ClientInfoSchema,
  KeyProofSchema,
  ServerHelloSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  HostHealthReading,
  HostHealthSubsystemRef,
  HostRouterConfiguration,
} from "./host-router.ts";
import type {
  HostBundleCoordinator,
} from "./host-bundle-coordinator.ts";
import {
  defaultDeniedGrant,
  DurableHostRouter,
} from "./host-router.ts";
import {
  authenticate,
  createSpaceRequest,
  databasePath,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {

for (
    const [streamKind, message] of [
      [
        StreamKind.GRANT_AUDIT,
        "Grant-audit stream must be owned by core.grants/1",
      ],
      [
        StreamKind.BOARD_EVENTS,
        "Board stream must be owned by profile.work/1",
      ],
    ] as const
  ) {
    test(`rejects reserved stream ${streamKind} under an unrelated capability`, () => {
      const values = fixture();
      try {
        values.configuration.serverHello.capabilities.push(
          create(CapabilitySchema, {
            name: `test.reserved-stream-${streamKind}`,
            version: 1,
            streams: [
              create(StreamCapabilitySchema, {
                kind: streamKind,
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
        expect(() => new DurableHostRouter(values.configuration))
          .toThrow(message);
      } finally {
        values.repository.close();
      }
    });
  }

test("routes generated Bundle initiation through the injected coordinator", () => {
    const values = fixture();
    values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
      name: "core.bundles",
      version: 1,
    }));
    const calls: string[] = [];
    const bundleTransfer = (transferUid: string, direction: TransferDirection) =>
      create(TransferSchema, {
        transferUid,
        direction,
        state: direction === TransferDirection.UPLOAD ? TransferState.OPEN : TransferState.COMPLETE,
        sizeBytes: 1n,
        contentSha256: new Uint8Array(32).fill(1),
        chunkSizeBytes: 1n,
        chunkCount: 1n,
        expiresAt: timestamp(1_900_000_000n),
      });
    const bundleCoordinator = {
      exportSpace: () => {
        calls.push("export");
        return { transfer: bundleTransfer("trf_bundle_export", TransferDirection.DOWNLOAD), replayed: false };
      },
      importSpace: () => {
        calls.push("import");
        return { transfer: bundleTransfer("trf_bundle_import", TransferDirection.UPLOAD), replayed: false };
      },
    } as unknown as HostBundleCoordinator;
    const configuration: HostRouterConfiguration = { ...values.configuration, bundleCoordinator };
    const { connection } = authenticate(configuration, values.pair.privateKey);
    const created = connection.handleRequest(createSpaceRequest(uid("req", 980), "bundle-source"));
    const createdPayload = created.response.result.case === "payload"
      ? anyUnpack(created.response.result.value, CreateSpaceResponseSchema)
      : undefined;
    const spaceUid = createdPayload?.space?.spaceUid;
    expect(spaceUid).toBeDefined();
    const exported = connection.handleRequest(request(
      uid("req", 981),
      "spaces.v1.BundleService.ExportSpace",
      ExportSpaceRequestSchema,
      create(ExportSpaceRequestSchema, {
        spaceUid: spaceUid!,
        exportTarget: {
          case: "localPlaintextBackup",
          value: { $typeName: "spaces.v1.LocalPlaintextBackup", confirmationRef: "test-only" },
        },
        idempotencyKey: "export-bundle",
      }),
    ));
    const exportedPayload = exported.response.result.case === "payload"
      ? anyUnpack(exported.response.result.value, ExportSpaceResponseSchema)
      : undefined;
    expect(exportedPayload?.transfer?.transferUid).toBe("trf_bundle_export");
    const imported = connection.handleRequest(request(
      uid("req", 982),
      "spaces.v1.BundleService.ImportSpace",
      ImportSpaceRequestSchema,
      create(ImportSpaceRequestSchema, {
        sizeBytes: 1n,
        contentSha256: new Uint8Array(32).fill(1),
        idempotencyKey: "import-bundle",
      }),
    ));
    const importedPayload = imported.response.result.case === "payload"
      ? anyUnpack(imported.response.result.value, ImportSpaceResponseSchema)
      : undefined;
    expect(importedPayload?.transfer?.transferUid).toBe("trf_bundle_import");
    expect(calls).toEqual(["export", "import"]);
    connection.close();
    values.repository.close();
  });

test("returns a bounded authenticated Health snapshot with Host-derived aggregate", () => {
    const values = fixture();
    let probe: () => readonly HostHealthReading[] = () => [
      { subsystemRef: "host.transport", state: HealthState.HEALTHY },
      { subsystemRef: "host.store", state: HealthState.HEALTHY },
    ];
    let configuredSubsystems: readonly HostHealthSubsystemRef[] = [
      "host.store", "host.transport",
    ];
    const configuration: HostRouterConfiguration = {
      ...values.configuration,
      healthProvider: {
        get configuredSubsystems() { return configuredSubsystems; },
        snapshot: () => probe(),
      },
    };
    try {
      expect(() => new DurableHostRouter({
        ...configuration,
        healthProvider: {
          configuredSubsystems: ["host.worker"],
          snapshot: () => [],
        },
      })).toThrow("provider registry");
      const { connection } = authenticate(configuration, values.pair.privateKey);
      const invoke = (number: number) => connection.handleRequest(request(
        uid("req", number),
        "spaces.v1.HealthService.GetHealth",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      ));

      let routed = invoke(780);
      let response = anyUnpack(successPayload(routed), GetHealthResponseSchema);
      expect(response).toMatchObject({
        state: HealthState.HEALTHY,
        subsystems: [
          { subsystemRef: "host.store", state: HealthState.HEALTHY },
          { subsystemRef: "host.transport", state: HealthState.HEALTHY },
        ],
      });
      expect(response?.checkedAt).toEqual(timestamp());
      expect(routed.events).toEqual([]);
      expect(values.authorization.requests).toEqual([]);

      configuredSubsystems = ["host.store", "host.transport", "host.worker"];
      probe = () => [
        { subsystemRef: "host.store", state: HealthState.HEALTHY },
        { subsystemRef: "host.transport", state: HealthState.HEALTHY },
        {
          subsystemRef: "host.worker",
          state: HealthState.UNAVAILABLE,
          diagnosticRef: "worker.not_running",
        },
      ];
      response = anyUnpack(successPayload(invoke(781)), GetHealthResponseSchema);
      expect(response?.state).toBe(HealthState.DEGRADED);

      configuredSubsystems = ["host.store", "host.transport"];
      probe = () => [
        { subsystemRef: "host.store", state: HealthState.UNAVAILABLE },
        { subsystemRef: "host.transport", state: HealthState.DEGRADED },
      ];
      response = anyUnpack(successPayload(invoke(782)), GetHealthResponseSchema);
      expect(response?.state).toBe(HealthState.UNAVAILABLE);

      probe = () => [{ subsystemRef: "host.store", state: HealthState.HEALTHY }];
      routed = invoke(783);
      expect(routed.response.result.case).toBe("error");
      if (routed.response.result.case === "error") {
        expect(routed.response.result.value.code).toBe(ErrorCode.INTERNAL);
        expect(routed.response.result.value.message).toBe("Host health snapshot is unavailable");
      }

      probe = () => [
        {
          subsystemRef: "host.store",
          state: HealthState.DEGRADED,
          diagnosticRef: "credential.abcd1234",
        } as unknown as HostHealthReading,
        { subsystemRef: "host.transport", state: HealthState.HEALTHY },
      ];
      routed = invoke(784);
      expect(routed.response.result.case).toBe("error");
      expect(JSON.stringify(routed.response)).not.toContain("credential.abcd1234");

      probe = () => { throw new Error("/secret/provider/account"); };
      routed = invoke(785);
      expect(routed.response.result.case).toBe("error");
      expect(JSON.stringify(routed.response)).not.toContain("secret");
    } finally {
      values.repository.close();
    }
  });

test("rejects unusable Artifact chunk and retention policies at construction", () => {
    const values = fixture();
    try {
      const policy = (overrides: Partial<NonNullable<HostRouterConfiguration["artifactPolicy"]>>) => ({
        maxArtifactBytes: 1_048_576n,
        chunkSizeBytes: 65_536n,
        transferLifetimeMilliseconds: 900_000,
        ...overrides,
      });
      expect(() => new DurableHostRouter({
        ...values.configuration,
        artifactPolicy: policy({ chunkSizeBytes: 0n }),
      })).toThrow("policy bounds");
      expect(() => new DurableHostRouter({
        ...values.configuration,
        artifactPolicy: policy({ chunkSizeBytes: 1_048_576n }),
      })).toThrow("frame limit");
      expect(() => new DurableHostRouter({
        ...values.configuration,
        artifactPolicy: policy({ transferLifetimeMilliseconds: 899_999 }),
      })).toThrow("shorter than advertised retention");
    } finally {
      values.repository.close();
    }
  });

test("authenticates a trusted key once and freezes exact capabilities", () => {
    const values = fixture();
    try {
      const { connection, welcome } = authenticate(values.configuration, values.pair.privateKey);
      expect(connection.state).toBe("ready");
      const invalidHello = clone(ServerHelloSchema, values.configuration.serverHello);
      invalidHello.capabilities[0]!.limits = {};
      expect(() => new DurableHostRouter({
        ...values.configuration,
        serverHello: invalidHello,
      })).toThrow("capability metadata");
      expect(welcome.principal?.principalUid).toBe(values.principal.principalUid);
      expect(welcome.grantedCapabilities).toEqual(values.configuration.serverHello.capabilities);
      expect(welcome.sessionUid.startsWith("ses_")).toBe(true);
    } finally {
      values.repository.close();
    }
  });

test("consumes the challenge before a failed signature can be retried", () => {
    const values = fixture();
    try {
      const connection = new DurableHostRouter(values.configuration).openConnection("loopback");
      const bad = create(ClientHelloSchema, {
        revision: 1,
        client: create(ClientInfoSchema, {
          clientType: "spaces-cli",
          clientVersion: "test",
        }),
        requestedCapabilities: [
          create(CapabilityRequestSchema, { name: "core.conversation", version: 1 }),
        ],
        auth: create(AuthCredentialSchema, {
          credential: {
            case: "keyProof",
            value: create(KeyProofSchema, {
              principalKey: values.pair.publicKey,
              signature: new Uint8Array(64),
            }),
          },
        }),
      });
      const first = connection.acceptClientHello(bad);
      expect("error" in first ? first.error.code : undefined).toBe(ErrorCode.UNAUTHENTICATED);
      const second = connection.acceptClientHello(bad);
      expect("error" in second ? second.error.code : undefined).toBe(ErrorCode.UNAUTHENTICATED);
      expect(connection.state).toBe("closed");
    } finally {
      values.repository.close();
    }
  });

test("requires the complete Client identity triple off loopback", () => {
    const values = fixture();
    try {
      const connection = new DurableHostRouter(values.configuration)
        .openConnection("non-loopback");
      const hello = create(ClientHelloSchema, {
        revision: 1,
        client: create(ClientInfoSchema, {
          clientType: "spaces-ios",
          clientVersion: "test",
        }),
        auth: create(AuthCredentialSchema, {
          credential: {
            case: "keyProof",
            value: create(KeyProofSchema, {
              principalKey: values.pair.publicKey,
              signature: new Uint8Array(64),
              clientUid: uid("clt", 9),
            }),
          },
        }),
      });
      const result = connection.acceptClientHello(hello);
      expect("error" in result ? result.error.code : undefined).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      values.repository.close();
    }
  });

test("commits CreateSpace and idempotency together across restart", () => {
    const path = databasePath();
    let values = fixture(path);
    const first = authenticate(values.configuration, values.pair.privateKey).connection
      .handleRequest(createSpaceRequest(uid("req", 1)));
    const firstResponse = anyUnpack(successPayload(first), CreateSpaceResponseSchema)!;
    expect(firstResponse.space?.name).toBe("Alpha");
    expect(values.repository.lastSequence(firstResponse.space!.spaceUid)).toBe(1n);
    values.repository.close();

    values = fixture(path);
    try {
      const replay = authenticate(values.configuration, values.pair.privateKey).connection
        .handleRequest(createSpaceRequest(uid("req", 2)));
      const replayResponse = anyUnpack(successPayload(replay), CreateSpaceResponseSchema)!;
      expect(replayResponse.space).toEqual(firstResponse.space);
      expect(values.repository.lastSequence(firstResponse.space!.spaceUid)).toBe(1n);
      expect(values.repository.snapshot(firstResponse.space!.spaceUid).threads).toHaveLength(1);
    } finally {
      values.repository.close();
    }
  });

test("same idempotency key with changed input fails without a second Space", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const first = connection.handleRequest(createSpaceRequest(uid("req", 3)));
      const space = anyUnpack(successPayload(first), CreateSpaceResponseSchema)!.space!;
      const conflict = connection.handleRequest(
        createSpaceRequest(uid("req", 4), "create-alpha", "Changed"),
      );
      expect(conflict.response.result.case).toBe("error");
      if (conflict.response.result.case === "error") {
        expect(conflict.response.result.value.code).toBe(ErrorCode.INVALID_ARGUMENT);
      }
      expect(values.repository.lastSequence(space.spaceUid)).toBe(1n);
    } finally {
      values.repository.close();
    }
  });

test("capability denial precedes grant evaluation and mutation", () => {
    const values = fixture();
    values.authorization.capabilityGranted = false;
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const result = connection.handleRequest(createSpaceRequest(uid("req", 5)));
      expect(result.response.result.case).toBe("error");
      if (result.response.result.case === "error") {
        expect(result.response.result.value.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      }
      expect(connection.handleRequest(request(
        uid("req", 505),
        "spaces.v1.HealthService.GetHealth",
        GetHealthRequestSchema,
        create(GetHealthRequestSchema),
      )).response.result.case).toBe("payload");
      expect(values.authorization.requests).toHaveLength(0);
    } finally {
      values.repository.close();
    }
  });

test("grant denial is typed and leaves CreateSpace write-free", () => {
    const values = fixture();
    values.authorization.result = defaultDeniedGrant;
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const result = connection.handleRequest(createSpaceRequest(uid("req", 6)));
      expect(result.response.result.case).toBe("error");
      if (result.response.result.case === "error") {
        expect(result.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
        expect(result.response.result.value.details[0]?.typeUrl).toBe(
          "type.googleapis.com/spaces.v1.GrantDenial",
        );
      }
      expect(values.authorization.requests[0]?.scope).toEqual({ hostWide: true });
    } finally {
      values.repository.close();
    }
  });

test("routes exact generated point reads and TurnView co-state", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const created = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 7)))),
        CreateSpaceResponseSchema,
      )!;
      const space = created.space!;
      const threadUid = space.defaultThreadUid;

      const getSpace = connection.handleRequest(request(
        uid("req", 8),
        "spaces.v1.SpaceService.GetSpace",
        GetSpaceRequestSchema,
        create(GetSpaceRequestSchema, { spaceUid: space.spaceUid }),
      ));
      expect(anyUnpack(successPayload(getSpace), GetSpaceResponseSchema)?.space).toEqual(space);

      const getThread = connection.handleRequest(request(
        uid("req", 9),
        "spaces.v1.ConversationService.GetThread",
        GetThreadRequestSchema,
        create(GetThreadRequestSchema, { threadUid }),
      ));
      expect(anyUnpack(successPayload(getThread), GetThreadResponseSchema)?.thread?.threadUid)
        .toBe(threadUid);

      const agent = create(ParticipantSchema, {
        participantUid: uid("prt", 10),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Agent",
        agentUid: uid("agt", 11),
        principalUid: uid("prn", 11),
        createdAt: timestamp(1n),
      });
      values.repository.admitParticipant(space.spaceUid, agent);
      const dispatchUid = uid("dsp", 12);
      const inputTurnUid = uid("trn", 13);
      const targetTurnUid = uid("trn", 14);
      const inputTurn = create(TurnSchema, {
        turnUid: inputTurnUid,
        spaceUid: space.spaceUid,
        threadUid,
        participantUid: values.participant.participantUid,
        dispatchUid,
        rootTurnUid: inputTurnUid,
        status: TurnStatus.COMPLETED,
        createdAt: timestamp(2n),
        completedAt: timestamp(2n),
      });
      const targetTurn = create(TurnSchema, {
        turnUid: targetTurnUid,
        spaceUid: space.spaceUid,
        threadUid,
        participantUid: agent.participantUid,
        dispatchUid,
        rootTurnUid: inputTurnUid,
        replyToTurnUid: inputTurnUid,
        status: TurnStatus.QUEUED,
        createdAt: timestamp(2n),
      });
      const dispatch = create(DispatchSchema, {
        dispatchUid,
        spaceUid: space.spaceUid,
        threadUid,
        inputTurnUid,
        status: DispatchStatus.RUNNING,
        targets: [
          create(DispatchTargetSchema, {
            participantUid: agent.participantUid,
            turnUid: targetTurnUid,
            turnStatus: TurnStatus.QUEUED,
          }),
        ],
        createdAt: timestamp(2n),
      });
      values.repository.append(space.spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchCreated",
            value: create(DispatchCreatedSchema, {
              dispatch,
              inputTurn,
              targetTurns: [targetTurn],
            }),
          },
        }),
      });

      const getTurn = connection.handleRequest(request(
        uid("req", 10),
        "spaces.v1.ConversationService.GetTurn",
        GetTurnRequestSchema,
        create(GetTurnRequestSchema, { turnUid: inputTurnUid }),
      ));
      const turnView = anyUnpack(successPayload(getTurn), GetTurnResponseSchema)?.turn;
      expect(turnView?.turn?.turnUid).toBe(inputTurnUid);
      expect(turnView?.annotations).toEqual([]);

      const getDispatch = connection.handleRequest(request(
        uid("req", 11),
        "spaces.v1.ConversationService.GetDispatch",
        GetDispatchRequestSchema,
        create(GetDispatchRequestSchema, { dispatchUid }),
      ));
      expect(anyUnpack(successPayload(getDispatch), GetDispatchResponseSchema)?.dispatch)
        .toEqual(dispatch);
    } finally {
      values.repository.close();
    }
  });
});
