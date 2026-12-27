import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskCancellationSchema,
  AskExpirySchema,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskResolvedEventSchema,
  AskResolutionSchema,
  AskAnswerSchema,
  AskSchema,
  AskState,
  GrantLevel as GrantLevelValue,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GetAskRequestSchema,
  GetAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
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
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  authenticate,
  createSpaceRequest,
  databasePath,
  enableAskCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("serves private exact Ask reads and snapshot-stable cross-Space pages", () => {
    const values = fixture();
    enableAskCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const alpha = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 1400), "asks-alpha"),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const beta = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 1401), "asks-beta"),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const alphaAgent = admitHostedAgent(
        values.repository,
        alpha.spaceUid,
        1400,
      );
      const betaAgent = admitHostedAgent(
        values.repository,
        beta.spaceUid,
        1401,
      );
      const raise = (
        spaceUid: string,
        threadUid: string,
        participantUid: string,
        askUid: string,
        prompt: string,
      ) => {
        values.repository.append(spaceUid, {
          participantUid,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askRaised",
              value: create(AskRaisedEventSchema, {
                ask: create(AskSchema, {
                  askUid,
                  spaceUid,
                  askingParticipantUid: participantUid,
                  threadUid,
                  kind: AskKind.QUESTION,
                  state: AskState.PENDING,
                  prompt,
                  options: [create(AskOptionSchema, {
                    optionKey: "continue",
                    label: "Continue",
                  })],
                  commitMode: AnswerCommitMode.FORK_RESUME,
                  createdAt: timestamp(),
                }),
              }),
            },
          }),
        });
      };
      const resolve = (
        spaceUid: string,
        askUid: string,
      ) => values.repository.append(spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid,
              state: AskState.ANSWERED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "answer",
                  value: create(AskAnswerSchema, {
                    selectedOptionKey: "continue",
                    answeringParticipantUid:
                      values.participant.participantUid,
                    committedMode: AnswerCommitMode.FORK_RESUME,
                  }),
                },
                resolvedAt: timestamp(),
              }),
            }),
          },
        }),
      });
      const alphaAskUid = uid("ask", 1400);
      const betaAskUid = uid("ask", 1401);
      raise(
        alpha.spaceUid,
        alpha.defaultThreadUid,
        alphaAgent.participantUid,
        alphaAskUid,
        "Alpha?",
      );
      raise(
        beta.spaceUid,
        beta.defaultThreadUid,
        betaAgent.participantUid,
        betaAskUid,
        "Beta?",
      );
      const alphaSnapshot = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1402),
          "spaces.v1.ConversationService.OpenConversationSnapshot",
          OpenConversationSnapshotRequestSchema,
          create(OpenConversationSnapshotRequestSchema, {
            spaceUid: alpha.spaceUid,
          }),
        ))),
        OpenConversationSnapshotResponseSchema,
      )!;
      resolve(alpha.spaceUid, alphaAskUid);

      const getAlpha = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1403),
          "spaces.v1.AskService.GetAsk",
          GetAskRequestSchema,
          create(GetAskRequestSchema, { askUid: alphaAskUid }),
        ))),
        GetAskResponseSchema,
      );
      expect(getAlpha?.ask).toMatchObject({
        askUid: alphaAskUid,
        state: AskState.ANSWERED,
      });
      expect(values.authorization.requests.at(-1)).toEqual(
        expect.objectContaining({
          participantUid: values.participant.participantUid,
          capability: "core.asks",
          level: GrantLevelValue.READ,
          scope: { spaceUid: alpha.spaceUid },
        }),
      );

      values.authorization.deniedSpaceUids.add(alpha.spaceUid);
      const deniedGet = connection.handleRequest(request(
        uid("req", 1404),
        "spaces.v1.AskService.GetAsk",
        GetAskRequestSchema,
        create(GetAskRequestSchema, { askUid: alphaAskUid }),
      ));
      expect(
        deniedGet.response.result.case === "error"
          ? deniedGet.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.NOT_FOUND);
      values.authorization.deniedSpaceUids.delete(alpha.spaceUid);

      const defaultPending = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1405),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(defaultPending.asks.map((ask) => ask.askUid))
        .toEqual([betaAskUid]);
      expect(Object.keys(defaultPending.asOfSeqBySpaceUid).sort())
        .toEqual([alpha.spaceUid, beta.spaceUid].sort());
      const oversized = connection.handleRequest(request(
        uid("req", 1411),
        "spaces.v1.AskService.ListAsks",
        ListAsksRequestSchema,
        create(ListAsksRequestSchema, { limit: 101 }),
      ));
      expect(
        oversized.response.result.case === "error"
          ? oversized.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.RESOURCE_EXHAUSTED);
      const duplicateState = connection.handleRequest(request(
        uid("req", 1412),
        "spaces.v1.AskService.ListAsks",
        ListAsksRequestSchema,
        create(ListAsksRequestSchema, {
          states: [AskState.PENDING, AskState.PENDING],
        }),
      ));
      expect(
        duplicateState.response.result.case === "error"
          ? duplicateState.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const firstPage = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1406),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            states: [AskState.PENDING, AskState.ANSWERED],
            limit: 1,
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      const expectedOrder = [
        { spaceUid: alpha.spaceUid, askUid: alphaAskUid },
        { spaceUid: beta.spaceUid, askUid: betaAskUid },
      ].sort((left, right) =>
        left.spaceUid.localeCompare(right.spaceUid) ||
        left.askUid.localeCompare(right.askUid)
      );
      expect(firstPage.asks.map((ask) => ask.askUid))
        .toEqual([expectedOrder[0]!.askUid]);
      expect(firstPage.nextCursor).not.toBe("");
      const cursorEnvelope = Buffer.from(
        firstPage.nextCursor,
        "base64url",
      );
      expect(cursorEnvelope.includes(Buffer.from(alpha.spaceUid, "utf8")))
        .toBe(false);
      expect(cursorEnvelope.includes(Buffer.from(beta.spaceUid, "utf8")))
        .toBe(false);
      expect(cursorEnvelope.includes(Buffer.from(alphaAskUid, "utf8")))
        .toBe(false);

      const laterAskUid = uid("ask", 1402);
      raise(
        beta.spaceUid,
        beta.defaultThreadUid,
        betaAgent.participantUid,
        laterAskUid,
        "Later?",
      );
      resolve(beta.spaceUid, betaAskUid);
      const secondPage = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1407),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            states: [AskState.PENDING, AskState.ANSWERED],
            limit: 1,
            cursor: firstPage.nextCursor,
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(secondPage.asks.map((ask) => ({
        askUid: ask.askUid,
        state: ask.state,
      }))).toEqual([{
        askUid: expectedOrder[1]!.askUid,
        state: expectedOrder[1]!.askUid === betaAskUid
          ? AskState.PENDING
          : AskState.ANSWERED,
      }]);
      expect(secondPage.asks.map((ask) => ask.askUid))
        .not.toContain(laterAskUid);
      expect(secondPage.asOfSeqBySpaceUid)
        .toEqual(firstPage.asOfSeqBySpaceUid);

      const cancelledAskUid = uid("ask", 1403);
      const expiredAskUid = uid("ask", 1404);
      raise(
        alpha.spaceUid,
        alpha.defaultThreadUid,
        alphaAgent.participantUid,
        cancelledAskUid,
        "Cancel?",
      );
      values.repository.append(alpha.spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: cancelledAskUid,
              state: AskState.CANCELLED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "cancellation",
                  value: create(AskCancellationSchema, {
                    reason: "router state filter",
                  }),
                },
                resolvedAt: timestamp(),
              }),
            }),
          },
        }),
      });
      raise(
        beta.spaceUid,
        beta.defaultThreadUid,
        betaAgent.participantUid,
        expiredAskUid,
        "Expire?",
      );
      values.repository.append(beta.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: expiredAskUid,
              state: AskState.EXPIRED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "expiry",
                  value: create(AskExpirySchema, {
                    reason: "router state filter",
                  }),
                },
                resolvedAt: timestamp(),
              }),
            }),
          },
        }),
      });
      const terminalStates = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1413),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            states: [AskState.EXPIRED, AskState.CANCELLED],
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(terminalStates.asks.map((ask) => [ask.askUid, ask.state]))
        .toEqual(([
          [cancelledAskUid, AskState.CANCELLED],
          [expiredAskUid, AskState.EXPIRED],
        ] as Array<[string, AskState]>).sort(
          ([left], [right]) => left.localeCompare(right),
        ));

      const sharedSnapshot = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1408),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            spaceUids: [alpha.spaceUid],
            snapshotCursor: alphaSnapshot.snapshotCursor,
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(sharedSnapshot.asks).toHaveLength(1);
      expect(sharedSnapshot.asks[0]).toMatchObject({
        askUid: alphaAskUid,
        state: AskState.PENDING,
      });
      expect(sharedSnapshot.asOfSeqBySpaceUid[alpha.spaceUid])
        .toBe(alphaSnapshot.asOfSeq);

      const sharedAskUids = [uid("ask", 1405), uid("ask", 1406)];
      for (const [index, askUid] of sharedAskUids.entries()) {
        raise(
          alpha.spaceUid,
          alpha.defaultThreadUid,
          alphaAgent.participantUid,
          askUid,
          `Shared ${index}?`,
        );
      }
      const continuedSnapshot = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1415),
          "spaces.v1.ConversationService.OpenConversationSnapshot",
          OpenConversationSnapshotRequestSchema,
          create(OpenConversationSnapshotRequestSchema, {
            spaceUid: alpha.spaceUid,
          }),
        ))),
        OpenConversationSnapshotResponseSchema,
      )!;
      for (const askUid of sharedAskUids) {
        resolve(alpha.spaceUid, askUid);
      }
      const sharedFirstPage = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1416),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            spaceUids: [alpha.spaceUid],
            states: [AskState.PENDING],
            snapshotCursor: continuedSnapshot.snapshotCursor,
            limit: 1,
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(sharedFirstPage.asks.map((ask) => [ask.askUid, ask.state]))
        .toEqual([[sharedAskUids[0]!, AskState.PENDING]]);
      expect(sharedFirstPage.nextCursor).not.toBe("");
      const sharedSecondPage = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1417),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            spaceUids: [alpha.spaceUid],
            states: [AskState.PENDING],
            snapshotCursor: continuedSnapshot.snapshotCursor,
            limit: 1,
            cursor: sharedFirstPage.nextCursor,
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(sharedSecondPage.asks.map((ask) => [ask.askUid, ask.state]))
        .toEqual([[sharedAskUids[1]!, AskState.PENDING]]);
      expect(sharedSecondPage.asOfSeqBySpaceUid)
        .toEqual(sharedFirstPage.asOfSeqBySpaceUid);

      values.authorization.deniedSpaceUids.add(beta.spaceUid);
      const staleAuthorization = connection.handleRequest(request(
        uid("req", 1414),
        "spaces.v1.AskService.ListAsks",
        ListAsksRequestSchema,
        create(ListAsksRequestSchema, {
          states: [AskState.PENDING, AskState.ANSWERED],
          limit: 1,
          cursor: firstPage.nextCursor,
        }),
      ));
      expect(
        staleAuthorization.response.result.case === "error"
          ? staleAuthorization.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
      const visibleOnly = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 1409),
          "spaces.v1.AskService.ListAsks",
          ListAsksRequestSchema,
          create(ListAsksRequestSchema, {
            states: [AskState.PENDING, AskState.ANSWERED],
          }),
        ))),
        ListAsksResponseSchema,
      )!;
      expect(Object.keys(visibleOnly.asOfSeqBySpaceUid))
        .toEqual([alpha.spaceUid]);
      expect(visibleOnly.asks.every((ask) => ask.spaceUid === alpha.spaceUid))
        .toBe(true);

      const tampered = `${
        firstPage.nextCursor.slice(0, -1)
      }${firstPage.nextCursor.endsWith("x") ? "y" : "x"}`;
      const invalidCursor = connection.handleRequest(request(
        uid("req", 1410),
        "spaces.v1.AskService.ListAsks",
        ListAsksRequestSchema,
        create(ListAsksRequestSchema, {
          states: [AskState.PENDING, AskState.ANSWERED],
          limit: 1,
          cursor: tampered,
        }),
      ));
      expect(
        invalidCursor.response.result.case === "error"
          ? invalidCursor.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      values.repository.close();
    }
  });

test("rejects an Ask boundary map that cannot fit one negotiated frame", () => {
    const values = fixture();
    try {
      const bootstrap = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection;
      for (let index = 0; index < 12; index += 1) {
        successPayload(bootstrap.handleRequest(
          createSpaceRequest(
            uid("req", 1450 + index),
            `Ask frame ${index}`,
          ),
        ));
      }
      values.configuration.serverHello.capabilities =
        values.configuration.serverHello.capabilities.filter(
          (capability) =>
            capability.name !== "core.transfer" &&
            capability.name !== "transport.binary",
        );
      values.configuration.serverHello.limits!.maxFrameBytes = 512;
      enableAskCapability(values);
      const connection = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection;
      const listed = connection.handleRequest(request(
        uid("req", 1465),
        "spaces.v1.AskService.ListAsks",
        ListAsksRequestSchema,
        create(ListAsksRequestSchema),
      ));
      expect(
        listed.response.result.case === "error"
          ? listed.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.RESOURCE_EXHAUSTED);
    } finally {
      values.repository.close();
    }
  });

test("requires a coordinator before advertising core.bundles/1", () => {
    const values = fixture();
    values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
      name: "core.bundles",
      version: 1,
    }));
    expect(() => new DurableHostRouter(values.configuration))
      .toThrow("requires a Host Bundle coordinator");
    values.repository.close();
  });

test("refuses to advertise Board without the negotiated repository frame guarantee", () => {
    const values = fixture();
    values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
      name: "profile.work",
      version: 1,
      streams: [
        create(StreamCapabilitySchema, {
          kind: StreamKind.BOARD_EVENTS,
          deliveryClass: StreamDeliveryClass.LOSSLESS,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.COMPLETE_HISTORY,
          }),
          maxQueueEvents: 64,
          maxQueueBytes: 1_048_576n,
        }),
      ],
    }));
    expect(() => new DurableHostRouter(values.configuration))
      .toThrow("repository to enforce the negotiated frame limit");
    values.repository.close();
  });

test("refuses to advertise profile.work/1 without its durable runtime", () => {
    const values = fixture();
    values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
      name: "profile.work",
      version: 1,
    }));
    expect(() => new DurableHostRouter(values.configuration))
      .toThrow("profile.work/1 requires the durable Work runtime");
    values.repository.close();
  });

test("refuses profile.work/1 Board retention weaker than the durable runtime", () => {
    const values = fixture(databasePath(), 1, () => FIXED_DATE, false, false, true);
    try {
      const limits = values.repository.workStorageLimits();
      values.configuration.serverHello.capabilities.push(create(CapabilitySchema, {
        name: "profile.work",
        version: 1,
        streams: [create(StreamCapabilitySchema, {
          kind: StreamKind.BOARD_EVENTS,
          deliveryClass: StreamDeliveryClass.LOSSLESS,
          retentionFloor: create(StreamRetentionFloorSchema, {
            mode: StreamRetentionMode.BOUNDED,
            minimumEvents: 1n,
          }),
          maxQueueEvents: 64,
          maxQueueBytes: 1_048_576n,
        })],
        limits: {
          max_page_size: BigInt(limits.maxPageSize),
          max_work_items_per_space: BigInt(limits.maxWorkItemsPerSpace),
          max_active_attempts_per_space: BigInt(limits.maxActiveAttemptsPerSpace),
          max_schedules_per_space: BigInt(limits.maxSchedulesPerSpace),
          max_command_timeout_ms: BigInt(limits.maxCommandTimeoutMilliseconds),
          max_verification_commands: BigInt(limits.maxVerificationCommands),
          max_command_result_bytes: BigInt(limits.maxCommandResultBytes),
          max_missed_run_grace_ms: BigInt(limits.maxMissedRunGraceMilliseconds),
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

      expect(() => new DurableHostRouter(configuration))
        .toThrow("profile.work/1 metadata does not match the durable Work runtime");

      const capability = configuration.serverHello.capabilities.at(-1)!;
      capability.streams[0]!.retentionFloor = create(StreamRetentionFloorSchema, {
        mode: StreamRetentionMode.COMPLETE_HISTORY,
      });
      capability.limits.unregistered_limit = 1n;
      expect(() => new DurableHostRouter(configuration))
        .toThrow("profile.work/1 metadata does not match the durable Work runtime");
    } finally {
      values.repository.close();
    }
  });
});
