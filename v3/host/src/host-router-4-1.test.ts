import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  GrantLevel as GrantLevelValue,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
  GetSpaceRequestSchema,
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
  ListSpacesRequestSchema,
  ListSpacesResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  admitHostedAgent,
  authenticate,
  createSpaceRequest,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("orders SubscribeResponse before replay and enforces active/unsubscribe state", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const delivered: bigint[] = [];
      connection.attachEventSink((event) => {
        delivered.push(event.seq);
        return true;
      });
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 40)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const stream = create(StreamRefSchema, {
        scopeUid: space.spaceUid,
        kind: StreamKind.SPACE_LEDGER,
      });
      const subscribe = () => connection.handleRequest(request(
        uid("req", 41),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream,
            start: { case: "fromEarliest", value: true },
          })],
        }),
      ));
      const result = subscribe();
      const response = anyUnpack(successPayload(result), SubscribeResponseSchema)!;
      expect(response.streams).toHaveLength(1);
      expect(response.streams[0]?.accepted).toBe(true);
      expect(response.streams[0]?.lastSeq).toBe(1n);
      expect(response.streams[0]?.retentionFloorSeq).toBe(1n);
      expect(result.events).toEqual([]);
      expect(delivered).toEqual([]);
      result.afterResponse?.();
      expect(delivered).toEqual([1n]);

      const active = connection.handleRequest(request(
        uid("req", 42),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, { stream })],
        }),
      ));
      const activeAck = anyUnpack(successPayload(active), SubscribeResponseSchema)!;
      expect(activeAck.streams[0]?.accepted).toBe(false);
      expect(activeAck.streams[0]?.error?.code).toBe(ErrorCode.ALREADY_EXISTS);
      expect(active.events).toEqual([]);

      const removed = connection.handleRequest(request(
        uid("req", 43),
        "spaces.v1.StreamControlService.Unsubscribe",
        UnsubscribeRequestSchema,
        create(UnsubscribeRequestSchema, { streams: [stream] }),
      ));
      expect(anyUnpack(successPayload(removed), UnsubscribeResponseSchema)).toBeDefined();
      const resumed = connection.handleRequest(request(
        uid("req", 44),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [create(StreamSelectorSchema, {
            stream,
            start: { case: "fromNow", value: true },
          })],
        }),
      ));
      expect(anyUnpack(successPayload(resumed), SubscribeResponseSchema)?.streams[0]?.accepted)
        .toBe(true);
      expect(resumed.events).toEqual([]);
      resumed.afterResponse?.();
      expect(delivered).toEqual([1n]);
      const updated = clone(
        ThreadSchema,
        values.repository.findThread(space.defaultThreadUid)!,
      );
      updated.title = "Delivered live";
      updated.updatedAt = timestamp(9n);
      values.repository.append(space.spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "threadUpdated",
            value: create(ThreadUpdatedSchema, { thread: updated }),
          },
        }),
      });
      connection.pumpSubscriptions();
      expect(delivered).toEqual([1n, 2n]);
      connection.close();
    } finally {
      values.repository.close();
    }
  });

test("validates subscription batches atomically and preserves selector order", () => {
    const values = fixture();
    values.configuration.serverHello.limits!.maxSubscriptions = 1;
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const firstSpace = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 45), "one"))),
        CreateSpaceResponseSchema,
      )!.space!;
      const secondSpace = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 46), "two"))),
        CreateSpaceResponseSchema,
      )!.space!;
      const selector = (spaceUid: string) => create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          scopeUid: spaceUid,
          kind: StreamKind.SPACE_LEDGER,
        }),
        start: { case: "fromNow", value: true },
      });

      const duplicate = connection.handleRequest(request(
        uid("req", 47),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [selector(firstSpace.spaceUid), selector(firstSpace.spaceUid)],
        }),
      ));
      expect(duplicate.response.result.case === "error" && duplicate.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);

      values.configuration.serverHello.limits!.maxSubscriptions = 2;
      const overCapacity = connection.handleRequest(request(
        uid("req", 48),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [selector(firstSpace.spaceUid), selector(secondSpace.spaceUid)],
        }),
      ));
      const capacityAcks = anyUnpack(
        successPayload(overCapacity),
        SubscribeResponseSchema,
      )!.streams;
      expect(capacityAcks.map((ack) => ack.error?.code)).toEqual([
        ErrorCode.RESOURCE_EXHAUSTED,
        ErrorCode.RESOURCE_EXHAUSTED,
      ]);
      expect(capacityAcks.every((ack) => ack.error?.retryable)).toBe(true);

      const ordered = connection.handleRequest(request(
        uid("req", 49),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, {
          streams: [
            create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                scopeUid: values.configuration.serverHello.hostUid,
                kind: StreamKind.GRANT_AUDIT,
              }),
            }),
            selector(firstSpace.spaceUid),
          ],
        }),
      ));
      const response = anyUnpack(successPayload(ordered), SubscribeResponseSchema)!;
      expect(response.streams.map((ack) => ack.stream?.kind)).toEqual([
        StreamKind.GRANT_AUDIT,
        StreamKind.SPACE_LEDGER,
      ]);
      expect(response.streams[0]?.error?.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      expect(response.streams[1]?.accepted).toBe(true);
    } finally {
      values.repository.close();
    }
  });

test("rejects wrong Any types, malformed typed uids, and request uid reuse", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const wrong = connection.handleRequest(request(
        uid("req", 12),
        "spaces.v1.SpaceService.CreateSpace",
        GetSpaceRequestSchema,
        create(GetSpaceRequestSchema, { spaceUid: uid("spc", 20) }),
      ));
      expect(wrong.response.result.case === "error" && wrong.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);

      const malformed = connection.handleRequest(request(
        uid("req", 13),
        "spaces.v1.SpaceService.GetSpace",
        GetSpaceRequestSchema,
        create(GetSpaceRequestSchema, { spaceUid: uid("thr", 20) }),
      ));
      expect(malformed.response.result.case === "error" && malformed.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);

      const first = createSpaceRequest(uid("req", 14), "one");
      expect(connection.handleRequest(first).response.result.case).toBe("payload");
      const reused = connection.handleRequest(first);
      expect(reused.response.result.case === "error" && reused.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      values.repository.close();
    }
  });

test("lists only authorized Spaces before pagination and binds directory cursors", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const spaces = [1, 2, 3].map((index) =>
        anyUnpack(
          successPayload(connection.handleRequest(
            createSpaceRequest(uid("req", 100 + index), `space-${index}`, `Space ${index}`),
          )),
          CreateSpaceResponseSchema,
        )!.space!
      );
      values.authorization.deniedSpaceUids.add(spaces[1]!.spaceUid);
      const first = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 110),
        "spaces.v1.SpaceService.ListSpaces",
        ListSpacesRequestSchema,
        create(ListSpacesRequestSchema, { limit: 1 }),
      ))), ListSpacesResponseSchema)!;
      expect(first.spaces.map((space) => space.spaceUid)).toEqual([
        spaces[0]!.spaceUid,
      ]);
      expect(first.nextCursor).toBeDefined();
      const second = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 111),
        "spaces.v1.SpaceService.ListSpaces",
        ListSpacesRequestSchema,
        create(ListSpacesRequestSchema, { limit: 1, cursor: first.nextCursor }),
      ))), ListSpacesResponseSchema)!;
      expect(second.spaces.map((space) => space.spaceUid)).toEqual([
        spaces[2]!.spaceUid,
      ]);
      expect(second.nextCursor).toBeUndefined();
      const rebound = connection.handleRequest(request(
        uid("req", 112),
        "spaces.v1.SpaceService.ListSpaces",
        ListSpacesRequestSchema,
        create(ListSpacesRequestSchema, {
          statuses: [SpaceStatus.ARCHIVED],
          limit: 1,
          cursor: first.nextCursor,
        }),
      ));
      expect(rebound.response.result.case === "error" && rebound.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.authorization.requests.filter((entry) =>
        "spaceUid" in entry.scope && entry.level === GrantLevelValue.READ
      ).length).toBeGreaterThanOrEqual(3);
    } finally {
      values.repository.close();
    }
  });

test("lists the durable roster with exact kind, activity, cap, and cursor rules", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 120)))),
        CreateSpaceResponseSchema,
      )!.space!;
      const active = admitHostedAgent(values.repository, space.spaceUid, 130);
      const inactive = create(ParticipantSchema, {
        participantUid: uid("prt", 131),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Retired Agent",
        agentUid: uid("agt", 131),
        principalUid: uid("prn", 131),
        createdAt: timestamp(2n),
        deactivatedAt: timestamp(3n),
      });
      values.repository.admitParticipant(space.spaceUid, inactive);
      const activeOnly = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 121),
        "spaces.v1.SpaceService.ListParticipants",
        ListParticipantsRequestSchema,
        create(ListParticipantsRequestSchema, {
          spaceUid: space.spaceUid,
          kinds: [ParticipantKind.HOSTED_AGENT],
          limit: 1,
        }),
      ))), ListParticipantsResponseSchema)!;
      expect(activeOnly.participants.map((participant) => participant.participantUid))
        .toEqual([active.participantUid]);
      expect(activeOnly.nextCursor).toBeUndefined();
      const all = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 122),
        "spaces.v1.SpaceService.ListParticipants",
        ListParticipantsRequestSchema,
        create(ListParticipantsRequestSchema, {
          spaceUid: space.spaceUid,
          kinds: [ParticipantKind.HOSTED_AGENT],
          includeDeactivated: true,
          limit: 100,
        }),
      ))), ListParticipantsResponseSchema)!;
      expect(all.participants.map((participant) => participant.participantUid))
        .toEqual([active.participantUid, inactive.participantUid]);
      const overCap = connection.handleRequest(request(
        uid("req", 123),
        "spaces.v1.SpaceService.ListParticipants",
        ListParticipantsRequestSchema,
        create(ListParticipantsRequestSchema, {
          spaceUid: space.spaceUid,
          limit: 101,
        }),
      ));
      expect(overCap.response.result.case === "error" && overCap.response.result.value.code)
        .toBe(ErrorCode.RESOURCE_EXHAUSTED);
    } finally {
      values.repository.close();
    }
  });
});
