import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  ContentPartSchema,
  DispatchStatusChangedSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  TextPartSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CancelDispatchRequestSchema,
  CancelDispatchResponseSchema,
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateBridgeRequestSchema,
  CreateBridgeResponseSchema,
  CreateWorkItemRequestSchema,
  GetBridgeRequestSchema,
  GetBridgeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BoardEventSchema,
  BridgeState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamSelectorSchema,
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
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
import {
  BridgeRpcService,
  DurableBridgeService,
} from "./bridge-service.ts";
import {
  WorkRpcService,
} from "./work-service.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  databasePath,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("routes Bridge RPCs and observes their lifecycle on the Work-owned Board stream", () => {
    const values = fixture(databasePath(), 1, () => FIXED_DATE, false, false, true);
    let connection: ReturnType<typeof authenticate>["connection"] | undefined;
    const unavailableSources = new Set<string>();
    const source = {
      deliveryClass: () => "lossless" as const,
      validateAddressable(stream: { kind: StreamKind; scopeUid: string }) {
        if (unavailableSources.has(`${stream.kind}:${stream.scopeUid}`)) {
          throw new Error("unaddressable source");
        }
      },
      boundary: () => ({ lastSequence: 0n, retentionFloorSequence: 0n }),
      read: () => undefined,
    };
    const authority = {
      authorize() {},
      executionIdentity: () => ({
        principalUid: uid("pri", 902),
        participantUid: uid("prt", 902),
      }),
      requireActiveAutonomy() {},
    };
    const storage = new DurableBridgeService(databasePath(), {
      source,
      authority,
      allocateBridgeUid: () => uid("brg", 901),
      cursorKey: new Uint8Array(32).fill(9),
      leaseIssuer: { issue: () => { throw new Error("delivery unavailable in router fixture"); } },
      lifecycleEvents: { append() {} },
      limits: {
        maxPageSize: 100,
        maxBridgesPerSpace: 32,
        maxFilterValues: 32,
        maxPayloadBytes: 1_048_576,
        maxCommandTimeoutMs: 60_000,
        backoffInitialMs: 1_000,
        backoffMaxMs: 60_000,
      },
    });
    try {
      values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
        name: "profile.bridges",
        version: 1,
        limits: {
          max_page_size: 100n,
          max_bridges_per_space: 32n,
          max_bridge_filter_values: 32n,
          max_bridge_payload_bytes: 1_048_576n,
          max_command_timeout_ms: 60_000n,
          bridge_backoff_initial_ms: 1_000n,
          bridge_backoff_max_ms: 60_000n,
        },
      }));
      const workLimits = values.repository.workStorageLimits();
      values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
        name: "profile.work",
        version: 1,
        streams: [create(StreamCapabilitySchema, {
          kind: StreamKind.BOARD_EVENTS,
          deliveryClass: StreamDeliveryClass.LOSSLESS,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.COMPLETE_HISTORY,
          }),
          maxQueueEvents: 64,
          maxQueueBytes: BigInt(values.configuration.serverHello.limits!.maxFrameBytes),
        })],
        limits: {
          max_page_size: BigInt(workLimits.maxPageSize),
          max_work_items_per_space: BigInt(workLimits.maxWorkItemsPerSpace),
          max_active_attempts_per_space: BigInt(workLimits.maxActiveAttemptsPerSpace),
          max_schedules_per_space: BigInt(workLimits.maxSchedulesPerSpace),
          max_command_timeout_ms: BigInt(workLimits.maxCommandTimeoutMilliseconds),
          max_verification_commands: BigInt(workLimits.maxVerificationCommands),
          max_command_result_bytes: BigInt(workLimits.maxCommandResultBytes),
          max_missed_run_grace_ms: BigInt(workLimits.maxMissedRunGraceMilliseconds),
        },
      }));
      const configuration = {
        ...values.configuration,
        bridgeService: new BridgeRpcService(storage),
        workService: new WorkRpcService({
          repository: values.repository,
          cursorKey: values.configuration.cursorKey,
          maximumFrameBytes: 1_048_576,
          uid: values.configuration.uid,
          clock: () => FIXED_DATE,
        }),
      };
      connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 1600)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const created = connection.handleRequest(request(
        uid("req", 1601),
        "spaces.v1.WorkService.CreateBridge",
        CreateBridgeRequestSchema,
        create(CreateBridgeRequestSchema, {
          idempotencyKey: "router-create-bridge",
          bridge: {
            spaceUid: space.spaceUid,
            name: "Audit sink",
            source: { scopeUid: space.spaceUid, kind: StreamKind.BOARD_EVENTS },
            filter: {},
            destination: {
              destination: {
                case: "webhook",
                value: { httpsUrl: "https://hooks.example.test/events" },
              },
            },
            autonomySessionUid: uid("aut", 901),
          },
        }),
      ));
      const bridge = anyUnpack(successPayload(created), CreateBridgeResponseSchema)!.bridge!;
      expect(bridge.state).toBe(BridgeState.ACTIVE);
      const read = connection.handleRequest(request(
        uid("req", 1602),
        "spaces.v1.WorkService.GetBridge",
        GetBridgeRequestSchema,
        create(GetBridgeRequestSchema, { bridgeUid: bridge.bridgeUid }),
      ));
      expect(anyUnpack(successPayload(read), GetBridgeResponseSchema)?.bridge).toEqual(bridge);

      const boardEvents: EventEnvelope[] = [];
      connection.attachEventSink((event) => {
        boardEvents.push(event);
        return true;
      });
      const subscribed = connection.handleRequest(request(
        uid("req", 1603),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream: { kind: StreamKind.BOARD_EVENTS, scopeUid: space.spaceUid },
            start: { case: "fromEarliest", value: true },
          })],
        }),
      ));
      expect(anyUnpack(successPayload(subscribed), SubscribeResponseSchema)?.streams[0])
        .toMatchObject({ accepted: true });
      subscribed.afterResponse?.();
      values.repository.appendBridgeLifecycleBoardEvent(
        uid("evt", 1604),
        space.spaceUid,
        create(BoardEventSchema, {
          event: {
            case: "bridgeCreated",
            value: {
              bridge: {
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
              },
              actor: {
                principalUid: values.principal.principalUid,
                participantUid: values.participant.participantUid,
              },
            },
          },
        }),
        values.participant.participantUid,
        FIXED_DATE,
      );
      connection.pumpSubscriptions();
      expect(boardEvents.map((event) => event.event.case === "board" && event.event.value.event.case))
        .toEqual(["bridgeCreated"]);
      for (const [index, kind, scopeUid] of [
        [0, StreamKind.SPACE_LEDGER, uid("spc", 910)],
        [1, StreamKind.BOARD_EVENTS, uid("spc", 911)],
        [2, StreamKind.MEMORY_EVENTS, uid("spc", 912)],
        [3, StreamKind.GRANT_AUDIT, uid("host", 913)],
        [4, StreamKind.TRANSFER, uid("trf", 914)],
      ] as const) {
        unavailableSources.add(`${kind}:${scopeUid}`);
        const rejected = connection.handleRequest(request(
          uid("req", 1610 + index),
          "spaces.v1.WorkService.CreateBridge",
          CreateBridgeRequestSchema,
          create(CreateBridgeRequestSchema, {
            idempotencyKey: `router-unaddressable-${kind}`,
            bridge: {
              spaceUid: space.spaceUid,
              name: "Unavailable source",
              source: { scopeUid, kind },
              filter: {},
              destination: {
                destination: {
                  case: "webhook",
                  value: { httpsUrl: "https://hooks.example.test/events" },
                },
              },
              autonomySessionUid: uid("aut", 901),
            },
          }),
        ));
        expect(rejected.response.result.case).toBe("error");
        expect(rejected.response.result.case === "error"
          ? rejected.response.result.value.code
          : undefined).toBe(ErrorCode.INVALID_ARGUMENT);
        expect(rejected.response.result.case === "error"
          ? rejected.response.result.value.message
          : undefined).toContain("BridgeSourceUnsupported");
      }
      const workTarget = admitHostedAgent(values.repository, space.spaceUid, 1605);
      successPayload(connection.handleRequest(request(
        uid("req", 1605),
        "spaces.v1.WorkService.CreateWorkItem",
        CreateWorkItemRequestSchema,
        create(CreateWorkItemRequestSchema, {
          idempotencyKey: uid("idem", 1605),
          workItem: {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            title: "Mixed Board stream proof",
            promptParts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "Prove Work and Bridge share one stream." }),
              },
            })],
            targetParticipantUids: [workTarget.participantUid],
            mode: WorkMode.MANUAL,
          },
        }),
      )));
      connection.pumpSubscriptions();
      expect(boardEvents.map((event) => event.event.case === "board" && event.event.value.event.case))
        .toEqual(["bridgeCreated", "workItemCreated"]);
    } finally {
      connection?.close();
      storage.close();
      values.repository.close();
    }
  });

test("routes CancelTurn and selected CancelDispatch targets with the authenticated actor", async () => {
    const values = fixture();
    try {
      const calls: Array<{ turnUid: string; actorParticipantUid: string }> = [];
      const allTargetSelections: Array<readonly string[] | undefined> = [];
      const configuration: HostRouterConfiguration = {
        ...values.configuration,
        executionCancellation: {
          cancelTurn: async (turnUid, actorParticipantUid, signal) => {
            calls.push({ turnUid, actorParticipantUid });
            if (signal.aborted) throw new Error("request cancelled before commit");
            values.repository.cancelUnleasedQueuedAgentTurn(
              turnUid,
              actorParticipantUid,
              "turn_cancelled",
            );
          },
          cancelDispatch: async (
            _dispatchUid,
            turnUids,
            allTargetTurnUids,
            actorParticipantUid,
            signal,
          ) => {
            allTargetSelections.push(allTargetTurnUids);
            await Promise.all(turnUids.map(async (turnUid) => {
              calls.push({ turnUid, actorParticipantUid });
              if (signal.aborted) throw new Error("request cancelled before commit");
              values.repository.cancelUnleasedQueuedAgentTurn(
                turnUid,
                actorParticipantUid,
                "dispatch_cancelled",
              );
            }));
          },
        },
      };
      const { connection } = authenticate(configuration, values.pair.privateKey);
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 970)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = admitHostedAgent(values.repository, space.spaceUid, 970);
      const sibling = admitHostedAgent(values.repository, space.spaceUid, 971);
      const dispatch = anyUnpack(
        successPayload(connection.handleRequest(createDispatchRequest(
          uid("req", 971),
          space.spaceUid,
          space.defaultThreadUid,
          [agent.participantUid, sibling.participantUid],
        ))),
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const turnUid = dispatch.targets[0]!.turnUid;
      const aborted = new AbortController();
      aborted.abort();
      const abortedResult = await connection.dispatchRequest(request(
        uid("req", 972),
        "spaces.v1.ConversationService.CancelTurn",
        CancelTurnRequestSchema,
        create(CancelTurnRequestSchema, { turnUid }),
      ), aborted.signal);
      expect(abortedResult.response.result.case).toBe("error");
      expect(abortedResult.response.result.case === "error"
        ? abortedResult.response.result.value.code
        : undefined).toBe(ErrorCode.CANCELLED);
      expect(values.repository.findTurnView(turnUid)?.turn?.status)
        .toBe(TurnStatus.QUEUED);
      expect(calls).toEqual([]);

      const syncOnly = request(
        uid("req", 973),
        "spaces.v1.ConversationService.CancelTurn",
        CancelTurnRequestSchema,
        create(CancelTurnRequestSchema, { turnUid }),
      );
      expect(connection.handleRequest(syncOnly).response.result.case).toBe("error");
      const reused = await connection.dispatchRequest(
        syncOnly,
        new AbortController().signal,
      );
      expect(reused.response.result.case === "error"
        ? reused.response.result.value.code
        : undefined).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(calls).toEqual([]);

      const result = await connection.dispatchRequest(request(
        uid("req", 974),
        "spaces.v1.ConversationService.CancelTurn",
        CancelTurnRequestSchema,
        create(CancelTurnRequestSchema, { turnUid }),
      ), new AbortController().signal);
      expect(result.response.result.case).toBe("payload");
      const response = result.response.result.case === "payload"
        ? anyUnpack(result.response.result.value, CancelTurnResponseSchema)
        : undefined;
      expect(response?.turn?.turnUid).toBe(turnUid);
      expect(response?.turn?.status).toBe(TurnStatus.CANCELLED);
      expect(values.repository.findTurnView(turnUid)?.turn?.status)
        .toBe(TurnStatus.CANCELLED);
      const siblingTurnUid = dispatch.targets[1]!.turnUid;
      expect(values.repository.findTurnView(siblingTurnUid)?.turn?.status)
        .toBe(TurnStatus.QUEUED);
      expect(calls).toEqual([{
        turnUid,
        actorParticipantUid: values.participant.participantUid,
      }]);

      const duplicateSelector = await connection.dispatchRequest(request(
        uid("req", 975),
        "spaces.v1.ConversationService.CancelDispatch",
        CancelDispatchRequestSchema,
        create(CancelDispatchRequestSchema, {
          dispatchUid: dispatch.dispatchUid,
          targetParticipantUids: [
            sibling.participantUid,
            sibling.participantUid,
          ],
        }),
      ), new AbortController().signal);
      expect(duplicateSelector.response.result.case === "error"
        ? duplicateSelector.response.result.value.code
        : undefined).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.repository.findTurnView(siblingTurnUid)?.turn?.status)
        .toBe(TurnStatus.QUEUED);

      const dispatchResult = await connection.dispatchRequest(request(
        uid("req", 976),
        "spaces.v1.ConversationService.CancelDispatch",
        CancelDispatchRequestSchema,
        create(CancelDispatchRequestSchema, {
          dispatchUid: dispatch.dispatchUid,
          targetParticipantUids: [sibling.participantUid],
        }),
      ), new AbortController().signal);
      expect(dispatchResult.response.result.case).toBe("payload");
      const dispatchResponse = dispatchResult.response.result.case === "payload"
        ? anyUnpack(
          dispatchResult.response.result.value,
          CancelDispatchResponseSchema,
        )
        : undefined;
      expect(dispatchResponse?.dispatch?.status).toBe(DispatchStatus.FAILED);
      expect(dispatchResponse?.dispatch?.targets.map((target) => target.turnStatus))
        .toEqual([TurnStatus.CANCELLED, TurnStatus.CANCELLED]);
      expect(calls.at(-1)).toEqual({
        turnUid: siblingTurnUid,
        actorParticipantUid: values.participant.participantUid,
      });
      expect(allTargetSelections).toEqual([undefined]);
    } finally {
      values.repository.close();
    }
  });

test("withdraws a BLOCKED Dispatch Ask for every target through the authenticated router", async () => {
    const values = fixture();
    try {
      const executionCancellation = new HostWorkerTurnCancellationController(
        values.repository,
        {} as HostWorkerExecutionCoordinator,
      );
      const { connection } = authenticate({
        ...values.configuration,
        executionCancellation,
      }, values.pair.privateKey);
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 977)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const first = admitHostedAgent(values.repository, space.spaceUid, 977);
      const second = admitHostedAgent(values.repository, space.spaceUid, 978);
      const dispatch = anyUnpack(
        successPayload(connection.handleRequest(createDispatchRequest(
          uid("req", 978),
          space.spaceUid,
          space.defaultThreadUid,
          [first.participantUid, second.participantUid],
        ))),
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const askUid = uid("ask", 979);
      values.repository.append(space.spaceUid, {
        participantUid: first.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: create(AskSchema, {
                askUid,
                spaceUid: space.spaceUid,
                askingParticipantUid: first.participantUid,
                threadUid: space.defaultThreadUid,
                dispatchUid: dispatch.dispatchUid,
                state: AskState.PENDING,
                prompt: "Approve budget?",
                allowsFreeText: true,
                createdAt: timestamp(),
              }),
            }),
          },
        }),
      });
      values.repository.append(space.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchStatusChanged",
            value: create(DispatchStatusChangedSchema, {
              dispatchUid: dispatch.dispatchUid,
              status: DispatchStatus.BLOCKED,
              targets: dispatch.targets,
              askUid,
            }),
          },
        }),
      });
      const before = values.repository.lastSequence(space.spaceUid);
      const cancelRequest = (requestUid: string) => request(
        requestUid,
        "spaces.v1.ConversationService.CancelDispatch",
        CancelDispatchRequestSchema,
        create(CancelDispatchRequestSchema, {
          dispatchUid: dispatch.dispatchUid,
          targetParticipantUids: [first.participantUid],
        }),
      );

      const result = await connection.dispatchRequest(
        cancelRequest(uid("req", 979)),
        new AbortController().signal,
      );
      const response = result.response.result.case === "payload"
        ? anyUnpack(result.response.result.value, CancelDispatchResponseSchema)
        : undefined;
      expect(response?.dispatch?.status).toBe(DispatchStatus.FAILED);
      expect(response?.dispatch?.targets.map((target) => target.turnStatus))
        .toEqual([TurnStatus.REJECTED, TurnStatus.REJECTED]);
      expect(values.repository.snapshot(space.spaceUid).asks)
        .toContainEqual(expect.objectContaining({
          askUid,
          state: AskState.CANCELLED,
        }));
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 3n);
      expect(
        values.repository.replay(space.spaceUid, before + 1n)
          .map((envelope) => envelope.participantUid),
      ).toEqual([
        values.participant.participantUid,
        values.participant.participantUid,
        values.participant.participantUid,
      ]);

      const replay = await connection.dispatchRequest(
        cancelRequest(uid("req", 980)),
        new AbortController().signal,
      );
      expect(replay.response.result.case).toBe("payload");
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 3n);
    } finally {
      values.repository.close();
    }
  });
});
