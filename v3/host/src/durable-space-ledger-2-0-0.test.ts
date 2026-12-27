import { describe, expect, test } from "bun:test";
import {
  create,
  equals,
} from "@bufbuild/protobuf";
import {
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  AnswerCommitMode,
  AskAnswerSchema,
  AskRaisedEventSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
  TurnCompletedSchema,
  TurnRejectedSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  MemoryEntryArchived_ArchiveReason,
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  FIXED_DATE,
  admitAgent,
  createFoundation,
  databasePath,
  dispatchCreated,
  equalMessages,
  foundationFor,
  ledger,
  memoryEntry,
  memoryIdempotency,
  open,
  partAdded,
  partDelta,
  threadUpdated,
  timestamp,
  turnStarted,
  updatedThread,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("commits terminal Turn and induced Dispatch status in one atomic fact", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const malformedStart = turnStarted();
      if (malformedStart.event.case !== "turnStarted") throw new Error("shape");
      malformedStart.event.value.turn!.startedAt = undefined;
      expect(() => repository.append("spc_alpha", { event: malformedStart }))
        .toThrow("queued-to-running");
      expect(repository.lastSequence("spc_alpha")).toBe(2n);
      const changedProvenance = turnStarted();
      if (changedProvenance.event.case !== "turnStarted") throw new Error("shape");
      changedProvenance.event.value.turn!.createdAt = timestamp(99n);
      expect(() => repository.append("spc_alpha", { event: changedProvenance }))
        .toThrow("immutable Turn attribution");
      expect(repository.lastSequence("spc_alpha")).toBe(2n);
      repository.append("spc_alpha", { event: turnStarted() });
      expect(repository.snapshot("spc_alpha").dispatches[0]?.targets[0]?.turnStatus)
        .toBe(TurnStatus.RUNNING);
      expect(repository.conversationAt("spc_alpha", 3n).dispatches[0]
        ?.dispatch.targets[0]?.turnStatus).toBe(TurnStatus.RUNNING);
      const committed = repository.appendBatch("spc_alpha", [
        {
          event: ledger({
            case: "turnCompleted",
            value: create(TurnCompletedSchema, {
              turnUid: "turn_agent",
              completedAt: timestamp(6n),
              dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                dispatchUid: "dsp_one",
                status: DispatchStatus.COMPLETED,
                targets: [
                  create(DispatchTargetSchema, {
                    participantUid: "prt_agent",
                    turnUid: "turn_agent",
                    turnStatus: TurnStatus.COMPLETED,
                  }),
                ],
                completedAt: timestamp(6n),
              }),
            }),
          }),
        },
      ]);
      expect(committed.map((value) => value.seq)).toEqual([4n]);
      const snapshot = repository.snapshot("spc_alpha");
      expect(snapshot.turns.find((value) => value.turnUid === "turn_agent")?.status)
        .toBe(TurnStatus.COMPLETED);
      expect(snapshot.dispatches[0]?.status).toBe(DispatchStatus.COMPLETED);
      expect(repository.conversationAt("spc_alpha", 4n).dispatches[0]
        ?.dispatch.status).toBe(DispatchStatus.COMPLETED);
    } finally {
      repository.close();
    }
  });

test("rejects malformed terminal Dispatch snapshots without projection drift", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.appendBatch("spc_alpha", [
        { event: dispatchCreated(), participantUid: "prt_owner" },
        { event: turnStarted() },
      ]);
      const completion = () => ledger({
        case: "turnCompleted",
        value: create(TurnCompletedSchema, {
          turnUid: "turn_agent",
          completedAt: timestamp(6n),
          dispatchStatusChanged: create(DispatchStatusChangedSchema, {
            dispatchUid: "dsp_one",
            status: DispatchStatus.COMPLETED,
            targets: [create(DispatchTargetSchema, {
              participantUid: "prt_agent",
              turnUid: "turn_agent",
              turnStatus: TurnStatus.COMPLETED,
            })],
            completedAt: timestamp(6n),
          }),
        }),
      });

      const wrongAggregate = completion();
      if (wrongAggregate.event.case !== "turnCompleted") throw new Error("shape");
      wrongAggregate.event.value.dispatchStatusChanged!.status = DispatchStatus.PARTIAL;
      expect(() => repository.append("spc_alpha", { event: wrongAggregate }))
        .toThrow("invalid aggregate");

      const missingCompletion = completion();
      if (missingCompletion.event.case !== "turnCompleted") throw new Error("shape");
      missingCompletion.event.value.dispatchStatusChanged!.completedAt = undefined;
      expect(() => repository.append("spc_alpha", { event: missingCompletion }))
        .toThrow("invalid completion state");

      const changedIdentity = completion();
      if (changedIdentity.event.case !== "turnCompleted") throw new Error("shape");
      changedIdentity.event.value.dispatchStatusChanged!.targets[0]!.participantUid = "prt_owner";
      expect(() => repository.append("spc_alpha", { event: changedIdentity }))
        .toThrow("target identities");

      expect(repository.lastSequence("spc_alpha")).toBe(3n);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === "turn_agent"
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.snapshot("spc_alpha").dispatches[0]?.status)
        .toBe(DispatchStatus.RUNNING);
    } finally {
      repository.close();
    }
  });

test("restores a pristine queued Turn as REJECTED with its aggregate at one seq", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const completedAt = timestamp(6n);
      const error = create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: "restored denial",
      });
      const envelope = repository.append("spc_alpha", {
        event: ledger({
          case: "turnRejected",
          value: create(TurnRejectedSchema, {
            turnUid: "turn_agent",
            error,
            completedAt,
            dispatchStatusChanged: create(DispatchStatusChangedSchema, {
              dispatchUid: "dsp_one",
              status: DispatchStatus.FAILED,
              targets: [create(DispatchTargetSchema, {
                participantUid: "prt_agent",
                turnUid: "turn_agent",
                turnStatus: TurnStatus.REJECTED,
              })],
              completedAt,
            }),
          }),
        }),
      });
      expect(envelope.seq).toBe(3n);
      const snapshot = repository.snapshot("spc_alpha");
      const rejected = snapshot.turns.find((value) => value.turnUid === "turn_agent");
      expect(rejected?.status).toBe(TurnStatus.REJECTED);
      expect(rejected?.error).toEqual(error);
      expect(snapshot.dispatches[0]?.status).toBe(DispatchStatus.FAILED);
      expect(repository.conversationAt("spc_alpha", 3n).turns.find((value) =>
        value.view.turn?.turnUid === "turn_agent"
      )?.view.turn?.status).toBe(TurnStatus.REJECTED);
      expect(repository.conversationAt("spc_alpha", 3n).dispatches[0]
        ?.dispatch.status).toBe(DispatchStatus.FAILED);
    } finally {
      repository.close();
    }
  });

test("blocks Space archive while a Turn, Dispatch, or Ask can still append", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const dispatchHead = repository.lastSequence("spc_alpha");
      expect(() => repository.updateSpace(
        "spc_alpha",
        { name: "Must roll back", archive: true },
        "prt_owner",
        new Date(FIXED_DATE.getTime() + 1_000),
      )).toThrow("live ledger producers");
      expect(repository.lastSequence("spc_alpha")).toBe(dispatchHead);
      expect(repository.findSpace("spc_alpha")?.status).toBe(SpaceStatus.ACTIVE);
      expect(repository.findSpace("spc_alpha")?.name).toBe("Alpha");

      const beta = foundationFor("spc_beta", "thr_beta", "Beta");
      repository.createSpace({
        ...beta,
        defaultThread: beta.thread,
        emittedAt: FIXED_DATE,
      });
      repository.append("spc_beta", {
        participantUid: beta.creator.participantUid,
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid: "ask_beta",
              spaceUid: "spc_beta",
              askingParticipantUid: beta.creator.participantUid,
              threadUid: "thr_beta",
              state: AskState.PENDING,
              prompt: "Archive now?",
              allowsFreeText: true,
              createdAt: timestamp(2n),
            }),
          }),
        }),
      });
      const askHead = repository.lastSequence("spc_beta");
      expect(() => repository.updateSpace(
        "spc_beta",
        { archive: true },
        beta.creator.participantUid,
        new Date(FIXED_DATE.getTime() + 2_000),
      )).toThrow("live ledger producers");
      expect(repository.lastSequence("spc_beta")).toBe(askHead);
      expect(repository.findSpace("spc_beta")?.status).toBe(SpaceStatus.ACTIVE);
    } finally {
      repository.close();
    }
  });

test("replaying generated events into a fresh repository yields an equal H2 snapshot", () => {
    const source = open();
    const target = open();
    try {
      createFoundation(source);
      createFoundation(target);
      admitAgent(source);
      admitAgent(target);
      source.appendBatch("spc_alpha", [
        { event: threadUpdated("Replayed") },
        { event: dispatchCreated(), participantUid: "prt_owner" },
        { event: turnStarted() },
        { event: partAdded() },
        { event: partDelta() },
        {
          participantUid: "prt_owner",
          event: ledger({
            case: "annotationChanged",
            value: create(AnnotationChangedSchema, {
              annotation: create(AnnotationSchema, {
                turnUid: "turn_agent",
                kind: AnnotationKind.REACTION,
                participantUid: "prt_owner",
                reaction: "ship-it",
                createdAt: timestamp(8n),
              }),
              active: true,
            }),
          }),
        },
        {
          event: ledger({
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: create(AskSchema, {
                askUid: "ask_replay",
                spaceUid: "spc_alpha",
                askingParticipantUid: "prt_agent",
                threadUid: "thr_main",
                state: AskState.PENDING,
                prompt: "Replay this ask?",
                allowsFreeText: true,
                createdAt: timestamp(9n),
              }),
            }),
          }),
        },
        {
          participantUid: "prt_owner",
          event: ledger({
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: "ask_replay",
              state: AskState.ANSWERED,
              resolution: {
                outcome: {
                  case: "answer",
                  value: create(AskAnswerSchema, {
                    text: "yes",
                    answeringParticipantUid: "prt_owner",
                    committedMode: AnswerCommitMode.FORK_RESUME,
                  }),
                },
                resolvedAt: timestamp(10n),
              },
            }),
          }),
        },
      ]);
      for (const envelope of source.replay("spc_alpha", 2n)) {
        if (envelope.event.case !== "ledger") throw new Error("expected ledger");
        target.append("spc_alpha", {
          event: envelope.event.value,
          ...(envelope.participantUid === undefined
            ? {}
            : { participantUid: envelope.participantUid }),
          emittedAt: FIXED_DATE,
        });
      }

      const left = source.snapshot("spc_alpha");
      const right = target.snapshot("spc_alpha");
      expect(left.asOfSequence).toBe(right.asOfSequence);
      expect(equals(SpaceSchema, left.space, right.space)).toBe(true);
      expect(equalMessages(ThreadSchema, left.threads, right.threads)).toBe(true);
      expect(equalMessages(TurnSchema, left.turns, right.turns)).toBe(true);
      expect(equalMessages(DispatchSchema, left.dispatches, right.dispatches)).toBe(
        true,
      );
      expect(
        equalMessages(AnnotationSchema, left.annotations, right.annotations),
      ).toBe(true);
      expect(equalMessages(AskSchema, left.asks, right.asks)).toBe(true);
    } finally {
      source.close();
      target.close();
    }
  });

test("rejects cross-Space facts and terminal mutation without sequence drift", () => {
    const repository = open();
    try {
      createFoundation(repository);
      const wrong = updatedThread("wrong scope");
      wrong.spaceUid = "spc_other";
      expect(() =>
        repository.append("spc_alpha", {
          event: ledger({
            case: "threadUpdated",
            value: create(ThreadUpdatedSchema, { thread: wrong }),
          }),
        })
      ).toThrow("another Space");
      expect(repository.lastSequence("spc_alpha")).toBe(1n);

      admitAgent(repository);
      expect(() =>
        repository.append("spc_alpha", { event: turnStarted() })
      ).toThrow("turn_uid does not exist");
      expect(repository.lastSequence("spc_alpha")).toBe(1n);
      repository.appendBatch("spc_alpha", [
        { event: dispatchCreated(), participantUid: "prt_owner" },
        { event: turnStarted() },
      ]);
      expect(() => repository.append("spc_alpha", {
          event: ledger({
            case: "turnCompleted",
            value: create(TurnCompletedSchema, {
              turnUid: "turn_agent",
              completedAt: timestamp(6n),
            }),
          }),
        })).toThrow("requires an atomic Dispatch snapshot");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
      repository.appendBatch("spc_alpha", [
        {
          event: ledger({
            case: "turnCompleted",
            value: create(TurnCompletedSchema, {
              turnUid: "turn_agent",
              completedAt: timestamp(6n),
              dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                dispatchUid: "dsp_one",
                status: DispatchStatus.COMPLETED,
                targets: [create(DispatchTargetSchema, {
                  participantUid: "prt_agent",
                  turnUid: "turn_agent",
                  turnStatus: TurnStatus.COMPLETED,
                })],
                completedAt: timestamp(6n),
              }),
            }),
          }),
        },
      ]);
      expect(() => repository.append("spc_alpha", { event: partAdded() })).toThrow(
        "terminal Turn is immutable",
      );
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });

test("migrates schema v5 and persists exact memory events across restart", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    expect(repository.memoryStreamBoundary("spc_alpha")).toEqual({
      lastSequence: 0n,
      retentionFloorSequence: 0n,
    });
    const created = repository.writeMemoryEntryIdempotent(
      memoryEntry("mem_one", { tags: ["shared"] }),
      memoryIdempotency("write-one"),
    );
    expect(created.replayed).toBe(false);
    expect(created.envelope?.seq).toBe(1n);
    expect(created.envelope?.event.case).toBe("memory");
    expect(created.envelope?.participantUid).toBe("prt_owner");
    repository.close();

    repository = open(path);
    try {
      expect(repository.memoryStreamBoundary("spc_alpha")).toEqual({
        lastSequence: 1n,
        retentionFloorSequence: 1n,
      });
      expect(repository.getMemoryEntry("mem_one").tags).toEqual(["shared"]);
      const replay = repository.replayMemoryPage("spc_alpha", 1n, 10);
      expect(replay).toHaveLength(1);
      expect(replay[0]?.event.case).toBe("memory");
      expect(
        replay[0]?.event.case === "memory"
          ? replay[0].event.value.event.case
          : undefined,
      ).toBe("entryCreated");
    } finally {
      repository.close();
    }
  });

test("makes write replay exact and rejects conflicting idempotency without drift", () => {
    const repository = open();
    try {
      createFoundation(repository);
      const entry = memoryEntry("mem_replay");
      const first = repository.writeMemoryEntryIdempotent(
        entry,
        memoryIdempotency("same", "request-a"),
      );
      const replay = repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_different"),
        memoryIdempotency("same", "request-a"),
      );
      expect(replay.replayed).toBe(true);
      expect(equals(MemoryEntrySchema, replay.entry, first.entry)).toBe(true);
      expect(replay.envelope).toBeUndefined();
      expect(() => repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_conflict"),
        memoryIdempotency("same", "request-b"),
      )).toThrow("different request");
      expect(repository.memoryStreamBoundary("spc_alpha").lastSequence).toBe(1n);
      expect(repository.queryMemory("spc_alpha", {
        includeArchived: true,
        includeSuperseded: true,
      }).entries).toHaveLength(1);
    } finally {
      repository.close();
    }
  });

test("serializes keyed and explicit supersession with execute-race enforcement", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_owner", { key: "instructions" }),
        memoryIdempotency("owner"),
      );
      expect(repository.findCurrentMemoryEntryByKey(
        "spc_alpha",
        "instructions",
      )?.memoryEntryUid).toBe("mem_owner");
      expect(() => repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_agent_denied", {
          creator: "prt_agent",
          key: "instructions",
          createdOffset: 11n,
        }),
        { ...memoryIdempotency("agent-denied"), principalUid: "prn_agent" },
      )).toThrow("execute grant required");
      expect(repository.memoryStreamBoundary("spc_alpha").lastSequence).toBe(1n);

      const replacement = repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_agent", {
          creator: "prt_agent",
          key: "instructions",
          createdOffset: 11n,
        }),
        { ...memoryIdempotency("agent"), principalUid: "prn_agent" },
        true,
      ).entry;
      expect(replacement.supersedesMemoryEntryUid).toBe("mem_owner");
      expect(repository.getMemoryEntry("mem_owner").supersededByMemoryEntryUid)
        .toBe("mem_agent");
      expect(repository.queryMemory("spc_alpha").entries.map((entry) =>
        entry.memoryEntryUid
      )).toEqual(["mem_agent"]);
      expect(repository.queryMemory("spc_alpha", {
        includeSuperseded: true,
      }).entries.map((entry) => entry.memoryEntryUid)).toEqual([
        "mem_agent",
        "mem_owner",
      ]);
      expect(() => repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_again", {
          supersedesMemoryEntryUid: "mem_owner",
          createdOffset: 12n,
        }),
        memoryIdempotency("again"),
      )).toThrow("not current");
      expect(() => repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_two-predecessors", {
          key: "instructions",
          supersedesMemoryEntryUid: "mem_owner",
          createdOffset: 12n,
        }),
        memoryIdempotency("two-predecessors"),
        true,
      )).toThrow("different predecessors");
      expect(repository.memoryStreamBoundary("spc_alpha").lastSequence).toBe(2n);
    } finally {
      repository.close();
    }
  });

test("reconstructs pinned H2 queries with exact filters and recency order", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_z", {
          createdOffset: 20n,
          tags: ["shared", "blue"],
          key: "z",
          kind: MemoryEntryKind.FACT,
        }),
        memoryIdempotency("z"),
      );
      repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_a", {
          createdOffset: 20n,
          tags: ["shared", "green"],
          key: "a",
          kind: MemoryEntryKind.NOTE,
        }),
        memoryIdempotency("a"),
      );
      const pinned = repository.queryMemory("spc_alpha", {
        tags: ["shared"],
      });
      expect(pinned.asOfSequence).toBe(2n);
      expect(pinned.entries.map((entry) => entry.memoryEntryUid)).toEqual([
        "mem_a",
        "mem_z",
      ]);
      repository.writeMemoryEntryIdempotent(
        memoryEntry("mem_new", { createdOffset: 30n, tags: ["shared"] }),
        memoryIdempotency("new"),
      );
      expect(repository.queryMemory("spc_alpha", {
        tags: ["shared"],
      }, pinned.asOfSequence).entries.map((entry) => entry.memoryEntryUid)).toEqual([
        "mem_a",
        "mem_z",
      ]);
      expect(repository.queryMemory("spc_alpha", {
        kinds: [MemoryEntryKind.FACT],
        tags: ["shared", "blue"],
        keys: ["z", "other"],
        createdAfterAt: timestamp(19n),
        createdBeforeAt: timestamp(21n),
      }).entries.map((entry) => entry.memoryEntryUid)).toEqual(["mem_z"]);
      expect(() => repository.memoryAt("spc_alpha", 4n)).toThrow(
        "newer than the retained memory stream",
      );
    } finally {
      repository.close();
    }
  });

test("materializes TTL once and preserves requested archives", () => {
    const path = databasePath();
    let now = new Date("2025-07-15T00:00:00.000Z");
    let repository = new DurableSpaceLedgerRepository(path, () => now);
    createFoundation(repository);
    repository.writeMemoryEntryIdempotent(
      memoryEntry("mem_ttl", { createdOffset: 10n, expiresOffset: 20n }),
      memoryIdempotency("ttl"),
    );
    repository.writeMemoryEntryIdempotent(
      memoryEntry("mem_archive", { createdOffset: 11n }),
      memoryIdempotency("archive-create"),
    );
    const archive = repository.archiveMemoryEntryIdempotent(
      "mem_archive",
      "prt_owner",
      FIXED_DATE,
      {
        ...memoryIdempotency("archive"),
        method: "spaces.v1.MemoryService.ArchiveMemoryEntry",
      },
    );
    expect(archive.envelope?.event.case).toBe("memory");
    const noOp = repository.archiveMemoryEntryIdempotent(
      "mem_archive",
      "prt_owner",
      new Date(FIXED_DATE.getTime() + 1_000),
      {
        ...memoryIdempotency("archive-again"),
        method: "spaces.v1.MemoryService.ArchiveMemoryEntry",
      },
    );
    expect(noOp.envelope).toBeUndefined();
    expect(noOp.entry.archivedAt).toEqual(archive.entry.archivedAt);
    now = new Date(Number(timestamp(20n).seconds) * 1_000);
    expect(repository.getMemoryEntry("mem_ttl").archivedAt).toBeDefined();
    expect(repository.materializeExpiredMemory("spc_alpha", now)).toHaveLength(0);
    const replay = repository.replayMemoryPage("spc_alpha", 1n, 20);
    expect(replay).toHaveLength(4);
    const expired = replay.find((envelope) =>
      envelope.event.case === "memory" &&
      envelope.event.value.event.case === "entryArchived" &&
      envelope.event.value.event.value.memoryEntryUid === "mem_ttl"
    );
    expect(
      expired?.event.case === "memory" &&
        expired.event.value.event.case === "entryArchived"
        ? expired.event.value.event.value.reason
        : undefined,
    ).toBe(MemoryEntryArchived_ArchiveReason.EXPIRED);
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => now);
    try {
      expect(repository.getMemoryEntry("mem_ttl").archivedAt).toBeDefined();
      expect(repository.memoryStreamBoundary("spc_alpha").lastSequence).toBe(4n);
    } finally {
      repository.close();
    }
  });
});
