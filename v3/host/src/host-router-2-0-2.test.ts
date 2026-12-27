import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  GrantLevel as GrantLevelValue,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CreateWorkItemRequestSchema,
  CreateWorkItemResponseSchema,
  GetWorkItemRequestSchema,
  GetWorkItemResponseSchema,
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamCapabilitySchema,
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionFloorSchema,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  WorkRpcService,
} from "./work-service.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  createIncompleteAskRouterForTesting,
  createIncompleteGrantRouterForTesting,
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  authenticate,
  createSpaceRequest,
  databasePath,
  enableAskCapability,
  enableGrantCapability,
  fixture,
  request,
  successPayload,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("routes durable Work create through the advertised profile", () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, false, false, true);
    try {
      const limits = values.repository.workStorageLimits();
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
          maxQueueBytes: 1_048_576n,
        })],
        limits: {
          max_page_size: BigInt(limits.maxPageSize),
          max_work_items_per_space: BigInt(limits.maxWorkItemsPerSpace),
          max_active_attempts_per_space:
            BigInt(limits.maxActiveAttemptsPerSpace),
          max_schedules_per_space: BigInt(limits.maxSchedulesPerSpace),
          max_command_timeout_ms:
            BigInt(limits.maxCommandTimeoutMilliseconds),
          max_verification_commands:
            BigInt(limits.maxVerificationCommands),
          max_command_result_bytes: BigInt(limits.maxCommandResultBytes),
          max_missed_run_grace_ms:
            BigInt(limits.maxMissedRunGraceMilliseconds),
        },
      }));
      const configuration: HostRouterConfiguration = {
        ...values.configuration,
        workService: new WorkRpcService({
          repository: values.repository,
          cursorKey: values.configuration.cursorKey,
          maximumFrameBytes: 1_048_576,
          uid: values.configuration.uid,
          clock: () => FIXED_DATE,
        }),
      };
      const connection = authenticate(configuration, values.pair.privateKey)
        .connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 941), "work-router"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 941);
      const routed = connection.handleRequest(request(
        uid("req", 942),
        "spaces.v1.WorkService.CreateWorkItem",
        CreateWorkItemRequestSchema,
        create(CreateWorkItemRequestSchema, {
          idempotencyKey: uid("idem", 942),
          workItem: {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            title: "Routed work",
            promptParts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "Do the work." }),
              },
            })],
            targetParticipantUids: [target.participantUid],
            mode: WorkMode.MANUAL,
          },
        }),
      ));
      const response = anyUnpack(
        successPayload(routed),
        CreateWorkItemResponseSchema,
      )!;
      expect(response.workItem?.title).toBe("Routed work");
      expect(values.repository.boardStreamBoundary(space.spaceUid).lastSequence)
        .toBe(1n);
    } finally {
      values.repository.close();
    }
  });

test("requires Space write authority before starting durable Work", () => {
    const values = fixture(
      databasePath(),
      1,
      () => FIXED_DATE,
      false,
      true,
      true,
      true,
    );
    try {
      const limits = values.repository.workStorageLimits();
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
          maxQueueBytes: 1_048_576n,
        })],
        limits: {
          max_page_size: BigInt(limits.maxPageSize),
          max_work_items_per_space: BigInt(limits.maxWorkItemsPerSpace),
          max_active_attempts_per_space:
            BigInt(limits.maxActiveAttemptsPerSpace),
          max_schedules_per_space: BigInt(limits.maxSchedulesPerSpace),
          max_command_timeout_ms:
            BigInt(limits.maxCommandTimeoutMilliseconds),
          max_verification_commands:
            BigInt(limits.maxVerificationCommands),
          max_command_result_bytes: BigInt(limits.maxCommandResultBytes),
          max_missed_run_grace_ms:
            BigInt(limits.maxMissedRunGraceMilliseconds),
        },
      }));
      const configuration: HostRouterConfiguration = {
        ...values.configuration,
        workService: new WorkRpcService({
          repository: values.repository,
          cursorKey: values.configuration.cursorKey,
          maximumFrameBytes: 1_048_576,
          uid: values.configuration.uid,
          clock: () => FIXED_DATE,
        }),
      };
      const connection = authenticate(configuration, values.pair.privateKey)
        .connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 943), "work-start-router"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 943);
      const workItem = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 944),
        "spaces.v1.WorkService.CreateWorkItem",
        CreateWorkItemRequestSchema,
        create(CreateWorkItemRequestSchema, {
          idempotencyKey: uid("idem", 944),
          workItem: {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            title: "Authorized start",
            promptParts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "Do the work." }),
              },
            })],
            targetParticipantUids: [target.participantUid],
            mode: WorkMode.MANUAL,
          },
        }),
      ))), CreateWorkItemResponseSchema)!.workItem!;
      const start = create(StartWorkItemRequestSchema, {
        workItemUid: workItem.workItemUid,
        idempotencyKey: uid("idem", 945),
        expectedRevisionCount: workItem.revisionCount,
      });

      values.authorization.deniedLevels.add(GrantLevelValue.WRITE);
      const readable = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 947),
        "spaces.v1.WorkService.GetWorkItem",
        GetWorkItemRequestSchema,
        create(GetWorkItemRequestSchema, { workItemUid: workItem.workItemUid }),
      ))), GetWorkItemResponseSchema)!;
      expect(readable.workItem).toEqual(workItem);
      const denied = connection.handleRequest(request(
        uid("req", 945),
        "spaces.v1.WorkService.StartWorkItem",
        StartWorkItemRequestSchema,
        start,
      ));
      expect(denied.response.result.case).toBe("error");
      if (denied.response.result.case === "error") {
        expect(denied.response.result.value.code).toBe(ErrorCode.PERMISSION_DENIED);
        expect(denied.response.result.value.details[0]?.typeUrl).toBe(
          "type.googleapis.com/spaces.v1.GrantDenial",
        );
      }
      expect(values.repository.findWorkItem(workItem.workItemUid)?.lastAttemptUid)
        .toBeUndefined();
      expect(values.authorization.requests.at(-1)).toMatchObject({
        capability: "profile.work",
        level: GrantLevelValue.WRITE,
        scope: { spaceUid: space.spaceUid },
      });

      values.authorization.deniedLevels.clear();
      const startedRoute = connection.handleRequest(request(
        uid("req", 946),
        "spaces.v1.WorkService.StartWorkItem",
        StartWorkItemRequestSchema,
        start,
      ));
      expect(startedRoute.response.result.case).toBe("payload");
      const started = anyUnpack(
        successPayload(startedRoute),
        StartWorkItemResponseSchema,
      )!;
      expect(started.workAttempt?.dispatchUid).toBeDefined();
    } finally {
      values.repository.close();
    }
  });

test("refuses incomplete Ask and Grant capability offers before handshake", () => {
    const asks = fixture();
    try {
      enableAskCapability(asks);
      expect(() => new DurableHostRouter(asks.configuration))
        .toThrow("core.asks/1 requires recovered Host construction");
      asks.configuration.serverHello.capabilities.find((capability) =>
        capability.name === "core.asks"
      )!.limits.max_ask_page_size = 99n;
      expect(() =>
        createIncompleteAskRouterForTesting(asks.configuration)
      ).toThrow("exact enforced Ask limits");
    } finally {
      asks.repository.close();
    }

    const missingGrantAuthority = fixture();
    try {
      enableGrantCapability(missingGrantAuthority);
      expect(() =>
        createIncompleteGrantRouterForTesting(
          missingGrantAuthority.configuration,
        )
      ).toThrow("requires durable security profile authority");
    } finally {
      missingGrantAuthority.repository.close();
    }

    const grants = fixture(
      databasePath(),
      1,
      () => FIXED_DATE,
      false,
      true,
    );
    try {
      enableGrantCapability(grants);
      expect(() => new DurableHostRouter(grants.configuration))
        .toThrow("core.grants/1 public runtime is unavailable");
      const grantCapability = grants.configuration.serverHello.capabilities
        .find((capability) => capability.name === "core.grants")!;
      grantCapability.limits.max_grant_page_size = 999n;
      expect(() =>
        createIncompleteGrantRouterForTesting(grants.configuration)
      ).toThrow("exact enforced Grant page limit");
      grantCapability.limits.max_grant_page_size = 1_000n;
      grantCapability.limits.unregistered_limit = 1n;
      expect(() =>
        createIncompleteGrantRouterForTesting(grants.configuration)
      ).toThrow("core.grants/1 metadata is invalid");
      delete grantCapability.limits.unregistered_limit;
      grants.configuration.serverHello.limits!.maxFrameBytes = 1_048_575;
      expect(() =>
        createIncompleteGrantRouterForTesting(grants.configuration)
      ).toThrow("repository to enforce the negotiated frame limit");
      grants.configuration.serverHello.limits!.maxFrameBytes = 1_048_576;
      grants.configuration.serverHello.capabilities.find((capability) =>
        capability.name === "core.grants"
      )!.streams[0]!.deliveryClass = StreamDeliveryClass.SNAPSHOT;
      expect(() =>
        createIncompleteGrantRouterForTesting(grants.configuration)
      ).toThrow("core.grants/1 metadata is invalid");
    } finally {
      grants.repository.close();
    }
  });
});
