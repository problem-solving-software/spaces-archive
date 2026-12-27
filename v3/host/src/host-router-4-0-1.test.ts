import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  SpaceLedgerEventSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
  ThreadUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
  CreateThreadResponseSchema,
  ListThreadsRequestSchema,
  ListThreadsResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
  DeleteSpaceResponseSchema,
  GetSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  FIXED_DATE,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  createThreadRequest,
  databasePath,
  deleteSpaceRequest,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
  updateSpaceRequest,
  updateThreadRequest,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("pins ListThreads pages to one authenticated cross-list snapshot", () => {
    const path = databasePath();
    let values = fixture(path);
    const authenticated = authenticate(values.configuration, values.pair.privateKey);
    const connection = authenticated.connection;
    const created = anyUnpack(
      successPayload(connection.handleRequest(createSpaceRequest(uid("req", 30)))),
      CreateSpaceResponseSchema,
    )!.space!;
    const secondThread = create(ThreadSchema, {
      threadUid: uid("thr", 500),
      spaceUid: created.spaceUid,
      title: "Second",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: values.participant.participantUid,
      createdAt: timestamp(3n),
      updatedAt: timestamp(3n),
    });
    values.repository.append(created.spaceUid, {
      participantUid: values.participant.participantUid,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "threadCreated",
          value: create(ThreadCreatedSchema, { thread: secondThread }),
        },
      }),
    });
    const opened = connection.handleRequest(request(
      uid("req", 31),
      "spaces.v1.ConversationService.OpenConversationSnapshot",
      OpenConversationSnapshotRequestSchema,
      create(OpenConversationSnapshotRequestSchema, { spaceUid: created.spaceUid }),
    ));
    const snapshot = anyUnpack(
      successPayload(opened),
      OpenConversationSnapshotResponseSchema,
    )!;
    expect(snapshot.asOfSeq).toBe(2n);

    const first = anyUnpack(successPayload(connection.handleRequest(request(
      uid("req", 32),
      "spaces.v1.ConversationService.ListThreads",
      ListThreadsRequestSchema,
      create(ListThreadsRequestSchema, {
        spaceUid: created.spaceUid,
        limit: 1,
        statuses: [ThreadStatus.ACTIVE],
        snapshotCursor: snapshot.snapshotCursor,
      }),
    ))), ListThreadsResponseSchema)!;
    expect(first.asOfSeq).toBe(2n);
    expect(first.threads.map((thread) => thread.title)).toEqual(["Main"]);
    expect(first.nextCursor).toBeDefined();

    const updatedDefault = clone(
      ThreadSchema,
      values.repository.findThread(created.defaultThreadUid)!,
    );
    updatedDefault.title = "Changed later";
    updatedDefault.status = ThreadStatus.ARCHIVED;
    updatedDefault.updatedAt = timestamp(4n);
    values.repository.append(created.spaceUid, {
      participantUid: values.participant.participantUid,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "threadUpdated",
          value: create(ThreadUpdatedSchema, { thread: updatedDefault }),
        },
      }),
    });
    const laterThread = clone(ThreadSchema, secondThread);
    laterThread.threadUid = uid("thr", 600);
    laterThread.title = "Created later";
    values.repository.append(created.spaceUid, {
      participantUid: values.participant.participantUid,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "threadCreated",
          value: create(ThreadCreatedSchema, { thread: laterThread }),
        },
      }),
    });

    const second = anyUnpack(successPayload(connection.handleRequest(request(
      uid("req", 33),
      "spaces.v1.ConversationService.ListThreads",
      ListThreadsRequestSchema,
      create(ListThreadsRequestSchema, {
        spaceUid: created.spaceUid,
        limit: 1,
        cursor: first.nextCursor,
        statuses: [ThreadStatus.ACTIVE],
        snapshotCursor: snapshot.snapshotCursor,
      }),
    ))), ListThreadsResponseSchema)!;
    expect(second.asOfSeq).toBe(2n);
    expect(second.threads.map((thread) => thread.title)).toEqual(["Second"]);
    expect(second.nextCursor).toBeUndefined();

    const tampered = `${snapshot.snapshotCursor.slice(0, -1)}x`;
    const invalid = connection.handleRequest(request(
      uid("req", 34),
      "spaces.v1.ConversationService.ListThreads",
      ListThreadsRequestSchema,
      create(ListThreadsRequestSchema, {
        spaceUid: created.spaceUid,
        snapshotCursor: tampered,
      }),
    ));
    expect(invalid.response.result.case === "error" && invalid.response.result.value.code)
      .toBe(ErrorCode.INVALID_ARGUMENT);

    const changedFilter = connection.handleRequest(request(
      uid("req", 36),
      "spaces.v1.ConversationService.ListThreads",
      ListThreadsRequestSchema,
      create(ListThreadsRequestSchema, {
        spaceUid: created.spaceUid,
        cursor: first.nextCursor,
        statuses: [ThreadStatus.ARCHIVED],
        snapshotCursor: snapshot.snapshotCursor,
      }),
    ));
    expect(
      changedFilter.response.result.case === "error" &&
        changedFilter.response.result.value.code,
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    const otherSpace = anyUnpack(
      successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 37), "other", "Other"),
      )),
      CreateSpaceResponseSchema,
    )!.space!;
    const crossSpace = connection.handleRequest(request(
      uid("req", 38),
      "spaces.v1.ConversationService.ListThreads",
      ListThreadsRequestSchema,
      create(ListThreadsRequestSchema, {
        spaceUid: otherSpace.spaceUid,
        snapshotCursor: snapshot.snapshotCursor,
      }),
    ));
    expect(
      crossSpace.response.result.case === "error" &&
        crossSpace.response.result.value.code,
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    values.repository.close();
    const otherPrincipal = fixture(path, 90);
    try {
      const crossPrincipal = authenticate(
        otherPrincipal.configuration,
        otherPrincipal.pair.privateKey,
      ).connection.handleRequest(request(
        uid("req", 39),
        "spaces.v1.ConversationService.ListThreads",
        ListThreadsRequestSchema,
        create(ListThreadsRequestSchema, {
          spaceUid: created.spaceUid,
          snapshotCursor: snapshot.snapshotCursor,
        }),
      ));
      expect(
        crossPrincipal.response.result.case === "error" &&
          crossPrincipal.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      otherPrincipal.repository.close();
    }
    values = fixture(path);
    try {
      const afterRestart = authenticate(values.configuration, values.pair.privateKey).connection;
      const replay = anyUnpack(successPayload(afterRestart.handleRequest(request(
        uid("req", 35),
        "spaces.v1.ConversationService.ListThreads",
        ListThreadsRequestSchema,
        create(ListThreadsRequestSchema, {
          spaceUid: created.spaceUid,
          snapshotCursor: snapshot.snapshotCursor,
        }),
      ))), ListThreadsResponseSchema)!;
      expect(replay.asOfSeq).toBe(2n);
      expect(replay.threads.map((thread) => thread.title)).toEqual(["Main", "Second"]);
    } finally {
      values.repository.close();
    }
  });

test("creates and updates Threads with exact replay, provenance, and H2 history", () => {
    const values = fixture();
    let now = FIXED_DATE;
    const forcedThreadUids: string[] = [];
    const baseUid = values.configuration.uid;
    const configuration = {
      ...values.configuration,
      clock: () => now,
      uid: (prefix: Parameters<HostRouterConfiguration["uid"]>[0]) =>
        prefix === "thr" && forcedThreadUids.length > 0
          ? forcedThreadUids.shift()!
          : baseUid(prefix),
    };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 300), "thread-space", "Threads"),
      )), CreateSpaceResponseSchema)!.space!;
      const originDispatch = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 301),
          space.spaceUid,
          space.defaultThreadUid,
          [],
          "origin-note",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const beforeCreate = values.repository.lastSequence(space.spaceUid);
      now = new Date(FIXED_DATE.getTime() + 1_000);
      const created = anyUnpack(successPayload(connection.handleRequest(
        createThreadRequest(
          uid("req", 302),
          space.spaceUid,
          "Branch",
          "branch-key",
          originDispatch.inputTurnUid,
        ),
      )), CreateThreadResponseSchema)!.thread!;
      expect(created.status).toBe(ThreadStatus.ACTIVE);
      expect(created.createdByParticipantUid).toBe(values.participant.participantUid);
      expect(created.originTurnUid).toBe(originDispatch.inputTurnUid);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(beforeCreate + 1n);
      expect(values.repository.threadsAt(space.spaceUid, beforeCreate)
        .some((thread) => thread.threadUid === created.threadUid)).toBe(false);
      expect(values.repository.threadsAt(space.spaceUid, beforeCreate + 1n)
        .some((thread) => thread.threadUid === created.threadUid)).toBe(true);
      expect(values.repository.snapshot(space.spaceUid).turns.filter((turn) =>
        turn.threadUid === created.threadUid)).toEqual([]);

      const replay = anyUnpack(successPayload(connection.handleRequest(
        createThreadRequest(
          uid("req", 303),
          space.spaceUid,
          "Branch",
          "branch-key",
          originDispatch.inputTurnUid,
        ),
      )), CreateThreadResponseSchema)!.thread!;
      expect(replay.threadUid).toBe(created.threadUid);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(beforeCreate + 1n);
      const conflict = connection.handleRequest(createThreadRequest(
        uid("req", 304),
        space.spaceUid,
        "Changed",
        "branch-key",
        originDispatch.inputTurnUid,
      ));
      expect(conflict.response.result.case === "error" && conflict.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      values.authorization.deniedSpaceUids.add(space.spaceUid);
      for (const deniedRequest of [
        createThreadRequest(
          uid("req", 337),
          space.spaceUid,
          "Branch",
          "branch-key",
          originDispatch.inputTurnUid,
        ),
        createThreadRequest(
          uid("req", 338),
          space.spaceUid,
          "Changed",
          "branch-key",
          originDispatch.inputTurnUid,
        ),
      ]) {
        const denied = connection.handleRequest(deniedRequest);
        expect(denied.response.result.case === "error" && denied.response.result.value.code)
          .toBe(ErrorCode.PERMISSION_DENIED);
      }
      values.authorization.deniedSpaceUids.delete(space.spaceUid);

      const createdUpdatedAt = created.updatedAt;
      now = new Date(FIXED_DATE.getTime() + 2_000);
      const noOp = anyUnpack(successPayload(connection.handleRequest(
        updateThreadRequest(uid("req", 305), created.threadUid, { title: "Branch" }),
      )), UpdateThreadResponseSchema)!.thread!;
      expect(noOp.updatedAt).toEqual(createdUpdatedAt);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(beforeCreate + 1n);

      for (const [offset, status] of [
        [3, ThreadStatus.RESOLVED],
        [4, ThreadStatus.ARCHIVED],
        [5, ThreadStatus.ACTIVE],
      ] as const) {
        now = new Date(FIXED_DATE.getTime() + offset * 1_000);
        const updated = anyUnpack(successPayload(connection.handleRequest(
          updateThreadRequest(uid("req", 305 + offset), created.threadUid, { status }),
        )), UpdateThreadResponseSchema)!.thread!;
        expect(updated.status).toBe(status);
      }
      expect(values.repository.threadsAt(space.spaceUid, beforeCreate + 1n)
        .find((thread) => thread.threadUid === created.threadUid)?.status)
        .toBe(ThreadStatus.ACTIVE);
      expect(values.repository.findThread(created.threadUid)?.status)
        .toBe(ThreadStatus.ACTIVE);

      const second = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 311), "other-thread-space", "Other"),
      )), CreateSpaceResponseSchema)!.space!;
      const crossSpace = connection.handleRequest(createThreadRequest(
        uid("req", 312),
        second.spaceUid,
        "Invalid provenance",
        "cross-space-origin",
        originDispatch.inputTurnUid,
      ));
      expect(crossSpace.response.result.case === "error" && crossSpace.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.repository.lastSequence(second.spaceUid)).toBe(1n);

      for (const malformed of [
        updateThreadRequest(uid("req", 313), created.threadUid, {}),
        updateThreadRequest(uid("req", 314), created.threadUid, { title: "" }),
        updateThreadRequest(uid("req", 315), created.threadUid, {
          status: ThreadStatus.UNSPECIFIED,
        }),
      ]) {
        const result = connection.handleRequest(malformed);
        expect(result.response.result.case === "error" && result.response.result.value.code)
          .toBe(ErrorCode.INVALID_ARGUMENT);
      }

      const retriedThreadUid = uid("thr", 901);
      forcedThreadUids.push(space.defaultThreadUid, retriedThreadUid);
      const retried = anyUnpack(successPayload(connection.handleRequest(
        createThreadRequest(uid("req", 341), space.spaceUid, "Retried", "retry-key"),
      )), CreateThreadResponseSchema)!.thread!;
      expect(retried.threadUid).toBe(retriedThreadUid);

      forcedThreadUids.push(
        space.defaultThreadUid,
        space.defaultThreadUid,
        space.defaultThreadUid,
        space.defaultThreadUid,
      );
      const exhausted = connection.handleRequest(createThreadRequest(
        uid("req", 342),
        space.spaceUid,
        "Exhausted",
        "exhausted-key",
      ));
      expect(
        exhausted.response.result.case === "error" &&
          exhausted.response.result.value.code,
      ).toBe(ErrorCode.INTERNAL);
      expect(values.repository.findThread(space.defaultThreadUid)?.title).toBe("Main");
    } finally {
      values.repository.close();
    }
  });

test("archives with a final StreamEnd and tombstones only after archive", () => {
    const path = databasePath();
    const values = fixture(path);
    let deletedSpaceUid = "";
    let deletedThreadUid = "";
    let otherSpaceUid = "";
    let now = FIXED_DATE;
    const configuration = { ...values.configuration, clock: () => now };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 320), "lifecycle-space", "Lifecycle"),
      )), CreateSpaceResponseSchema)!.space!;
      deletedSpaceUid = space.spaceUid;
      deletedThreadUid = space.defaultThreadUid;
      const other = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 321), "other-space", "Other"),
      )), CreateSpaceResponseSchema)!.space!;
      otherSpaceUid = other.spaceUid;

      const activeDelete = connection.handleRequest(deleteSpaceRequest(
        uid("req", 322),
        space.spaceUid,
        "delete-lifecycle",
      ));
      expect(activeDelete.response.result.case === "error" && activeDelete.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
      for (const malformed of [
        updateSpaceRequest(uid("req", 333), space.spaceUid, {}),
        updateSpaceRequest(uid("req", 334), space.spaceUid, {
          status: SpaceStatus.UNSPECIFIED,
        }),
        updateSpaceRequest(uid("req", 335), space.spaceUid, {
          status: SpaceStatus.ACTIVE,
        }),
      ]) {
        const result = connection.handleRequest(malformed);
        expect(result.response.result.case === "error" && result.response.result.value.code)
          .toBe(ErrorCode.INVALID_ARGUMENT);
      }

      now = new Date(FIXED_DATE.getTime() + 1_000);
      const renamed = anyUnpack(successPayload(connection.handleRequest(
        updateSpaceRequest(uid("req", 323), space.spaceUid, { name: "Renamed" }),
      )), UpdateSpaceResponseSchema)!.space!;
      expect(renamed.name).toBe("Renamed");
      expect(values.repository.lastSequence(space.spaceUid)).toBe(1n);
      const renamedAt = renamed.updatedAt;
      now = new Date(FIXED_DATE.getTime() + 2_000);
      const noOp = anyUnpack(successPayload(connection.handleRequest(
        updateSpaceRequest(uid("req", 324), space.spaceUid, { name: "Renamed" }),
      )), UpdateSpaceResponseSchema)!.space!;
      expect(noOp.updatedAt).toEqual(renamedAt);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(1n);

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const denied = connection.handleRequest(updateSpaceRequest(
        uid("req", 325),
        space.spaceUid,
        { name: "Denied" },
      ));
      expect(denied.response.result.case === "error" && denied.response.result.value.code)
        .toBe(ErrorCode.PERMISSION_DENIED);
      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      expect(values.repository.findSpace(space.spaceUid)?.name).toBe("Renamed");

      now = new Date(FIXED_DATE.getTime() + 3_000);
      const archived = anyUnpack(successPayload(connection.handleRequest(
        updateSpaceRequest(uid("req", 326), space.spaceUid, {
          status: SpaceStatus.ARCHIVED,
        }),
      )), UpdateSpaceResponseSchema)!.space!;
      expect(archived.status).toBe(SpaceStatus.ARCHIVED);
      expect(archived.archivedAt).toBeDefined();
      const replay = values.repository.replay(space.spaceUid);
      expect(replay.map((envelope) => envelope.seq)).toEqual([1n, 2n]);
      expect(replay[1]?.event.case).toBe("end");
      expect(replay[1]?.event.case === "end" ? replay[1].event.value.reason : undefined)
        .toBe("space_archived");
      expect(replay[1]?.participantUid).toBe(values.participant.participantUid);
      expect(() => values.repository.append(space.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "threadUpdated",
            value: create(ThreadUpdatedSchema, {
              thread: values.repository.findThread(space.defaultThreadUid),
            }),
          },
        }),
      })).toThrow("not active");

      const archivedCreate = connection.handleRequest(createThreadRequest(
        uid("req", 327),
        space.spaceUid,
        "Too late",
        "archived-create",
      ));
      expect(archivedCreate.response.result.case === "error" && archivedCreate.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
      const archivedUpdate = connection.handleRequest(updateThreadRequest(
        uid("req", 328),
        space.defaultThreadUid,
        { title: "Too late" },
      ));
      expect(archivedUpdate.response.result.case === "error" && archivedUpdate.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
      const reactivate = connection.handleRequest(updateSpaceRequest(
        uid("req", 336),
        space.spaceUid,
        { status: SpaceStatus.ACTIVE },
      ));
      expect(reactivate.response.result.case === "error" && reactivate.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);

      now = new Date(FIXED_DATE.getTime() + 4_000);
      const deleted = anyUnpack(successPayload(connection.handleRequest(
        deleteSpaceRequest(uid("req", 329), space.spaceUid, "delete-lifecycle"),
      )), DeleteSpaceResponseSchema)!;
      expect(deleted.spaceUid).toBe(space.spaceUid);
      expect(values.repository.findSpace(space.spaceUid)).toBeUndefined();
      expect(values.repository.findThread(space.defaultThreadUid)).toBeUndefined();
      expect(values.repository.listSpaces().some((candidate) =>
        candidate.spaceUid === space.spaceUid)).toBe(false);
      expect(() => values.repository.streamBoundary(space.spaceUid)).toThrow("does not exist");

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const deniedReplay = connection.handleRequest(deleteSpaceRequest(
        uid("req", 339),
        space.spaceUid,
        "delete-lifecycle",
      ));
      expect(
        deniedReplay.response.result.case === "error" &&
          deniedReplay.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      now = new Date(FIXED_DATE.getTime() + 99_000);
      const exactReplay = anyUnpack(successPayload(connection.handleRequest(
        deleteSpaceRequest(uid("req", 340), space.spaceUid, "delete-lifecycle"),
      )), DeleteSpaceResponseSchema)!;
      expect(exactReplay).toEqual(deleted);

      const getDeleted = connection.handleRequest(request(
        uid("req", 330),
        "spaces.v1.SpaceService.GetSpace",
        GetSpaceRequestSchema,
        create(GetSpaceRequestSchema, { spaceUid: space.spaceUid }),
      ));
      expect(getDeleted.response.result.case === "error" && getDeleted.response.result.value.code)
        .toBe(ErrorCode.NOT_FOUND);
    } finally {
      values.repository.close();
    }

    const reopened = fixture(path);
    try {
      const connection = authenticate(
        reopened.configuration,
        reopened.pair.privateKey,
      ).connection;
      const replay = anyUnpack(successPayload(connection.handleRequest(
        deleteSpaceRequest(uid("req", 331), deletedSpaceUid, "delete-lifecycle"),
      )), DeleteSpaceResponseSchema)!;
      expect(replay.spaceUid).toBe(deletedSpaceUid);
      expect(reopened.repository.findSpace(deletedSpaceUid)).toBeUndefined();
      expect(reopened.repository.findThread(deletedThreadUid)).toBeUndefined();
      const conflict = connection.handleRequest(deleteSpaceRequest(
        uid("req", 332),
        otherSpaceUid,
        "delete-lifecycle",
      ));
      expect(conflict.response.result.case === "error" && conflict.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
    } finally {
      reopened.repository.close();
    }
  });
});
