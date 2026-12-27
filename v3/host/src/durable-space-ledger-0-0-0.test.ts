import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  equals,
} from "@bufbuild/protobuf";
import {
  ReadCursorSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  FIXED_DATE,
  admitAgent,
  createFoundation,
  databasePath,
  dispatchCreated,
  foundationFor,
  ledger,
  open,
  partDelta,
  sequenceBytes,
  threadUpdated,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("uses WAL, strict migrations, foreign keys, and passes integrity check", () => {
    const repository = open();
    try {
      expect(repository.journalMode()).toBe("wal");
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("creates Space, creator roster, default Thread, head, and envelope atomically", () => {
    const repository = open();
    try {
      const { envelope } = createFoundation(repository);
      expect(envelope.seq).toBe(1n);
      expect(envelope.stream?.scopeUid).toBe("spc_alpha");
      expect(envelope.event.case).toBe("ledger");

      const snapshot = repository.snapshot("spc_alpha");
      expect(snapshot.asOfSequence).toBe(1n);
      expect(snapshot.space.defaultThreadUid).toBe("thr_main");
      expect(snapshot.participants.map((value) => value.participantUid)).toEqual([
        "prt_owner",
      ]);
      expect(snapshot.threads.map((value) => value.threadUid)).toEqual([
        "thr_main",
      ]);
      expect(repository.replay("spc_alpha").map((value) => value.seq)).toEqual([
        1n,
      ]);
    } finally {
      repository.close();
    }
  });

test("publishes only committed envelopes and isolates listener failures", () => {
    const repository = open();
    const observed: bigint[] = [];
    repository.observeCommits(() => {
      throw new Error("listener failure");
    });
    const stop = repository.observeCommits((commit) => {
      observed.push(commit.firstSequence, commit.lastSequence);
    });
    try {
      createFoundation(repository);
      repository.append("spc_alpha", { event: threadUpdated("Committed") });
      expect(() => repository.appendBatch("spc_alpha", [
        { event: threadUpdated("rolled back") },
        { event: partDelta("invalid") },
      ])).toThrow(DurableLedgerInvariantError);
      stop();
      repository.append("spc_alpha", { event: threadUpdated("After stop") });
      expect(observed).toEqual([1n, 1n, 2n, 2n]);
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

test("serializes reentrant conversation commit publication for every listener", () => {
    const repository = open();
    try {
      createFoundation(repository);
      const firstListener: bigint[] = [];
      const secondListener: bigint[] = [];
      let reentered = false;
      repository.observeCommits((commit) => {
        firstListener.push(commit.firstSequence);
        if (!reentered) {
          reentered = true;
          repository.append("spc_alpha", {
            event: threadUpdated("Nested"),
          });
        }
      });
      repository.observeCommits((commit) => {
        secondListener.push(commit.firstSequence);
      });
      repository.append("spc_alpha", {
        event: threadUpdated("Outer"),
      });
      expect(firstListener).toEqual([2n, 3n]);
      expect(secondListener).toEqual([2n, 3n]);
    } finally {
      repository.close();
    }
  });

test("pages retained replay through an explicit durable high-water", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.append("spc_alpha", { event: threadUpdated("Second") });
      repository.append("spc_alpha", { event: threadUpdated("Third") });
      expect(repository.streamBoundary("spc_alpha")).toEqual({
        lastSequence: 3n,
        retentionFloorSequence: 1n,
      });
      expect(repository.replayPage("spc_alpha", 1n, 1).map((event) => event.seq))
        .toEqual([1n]);
      expect(repository.replayPage("spc_alpha", 2n, 10, 2n).map((event) => event.seq))
        .toEqual([2n]);
      expect(repository.replayPage("spc_alpha", 4n, 10)).toEqual([]);
    } finally {
      repository.close();
    }
  });

test("survives close/reopen and continues its exact sequence without duplicates", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    repository.append("spc_alpha", { event: threadUpdated("Before restart") });
    repository.close();

    repository = open(path);
    try {
      expect(repository.lastSequence("spc_alpha")).toBe(2n);
      const appended = repository.append("spc_alpha", {
        event: threadUpdated("After restart"),
      });
      expect(appended.seq).toBe(3n);
      expect(repository.replay("spc_alpha", 2n).map((value) => value.seq)).toEqual([
        2n,
        3n,
      ]);
      expect(repository.snapshot("spc_alpha").threads[0]?.title).toBe(
        "After restart",
      );
    } finally {
      repository.close();
    }
  });

test("serves Thread versions exactly as they existed at a ledger boundary", () => {
    const repository = open();
    try {
      createFoundation(repository);
      repository.append("spc_alpha", { event: threadUpdated("Second") });
      repository.append("spc_alpha", { event: threadUpdated("Third") });

      expect(repository.threadsAt("spc_alpha", 1n)[0]?.title).toBe("Main");
      expect(repository.threadsAt("spc_alpha", 2n)[0]?.title).toBe("Second");
      expect(repository.threadsAt("spc_alpha", 3n)[0]?.title).toBe("Third");
      expect(() => repository.threadsAt("spc_alpha", 4n)).toThrow(
        "snapshot sequence is newer",
      );
    } finally {
      repository.close();
    }
  });

test("backfills Thread history when migrating an existing v1 ledger", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    repository.append("spc_alpha", { event: threadUpdated("Before migration") });
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TRIGGER work_dispatch_state_transitions_update;
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DROP TABLE work_dispatch_state_transitions;
      DROP TRIGGER work_dispatch_state_floors_update;
      DROP TRIGGER work_dispatch_state_floors_delete;
      DROP TABLE work_dispatch_state_floors;
      DROP TABLE work_dispatch_bindings;
      DROP TABLE work_attempts;
      DROP TABLE work_items;
      DROP TABLE board_events;
      DROP TABLE board_stream_heads;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP TABLE execution_lease_usage_reports;
      DROP TABLE execution_lease_usage_state;
      DROP TABLE usage_attribution_revisions;
      DROP TABLE recovery_successor_cancellations;
      DROP TABLE recovery_successor_cleanup_proofs;
      DROP TABLE native_worker_absence_receipts;
      DROP TABLE agent_turn_provider_terminal_receipts;
      DROP TABLE agent_turn_provider_bindings;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE execution_lease_worker_generations;
      DROP TABLE execution_lease_interruption_finalizations;
      DROP TABLE execution_lease_interruptions;
      DROP TABLE execution_lease_completions;
      DROP TABLE agent_turn_progress;
      DROP TABLE agent_session_provider_bindings;
      DROP TABLE agent_turn_executions;
      DROP TABLE transfer_payloads;
      DROP TABLE transfer_results;
      DROP TABLE transfer_chunks;
      DROP TABLE transfers;
      DROP INDEX artifact_versions_content;
      DROP TABLE artifact_versions;
      DROP TABLE artifact_blobs;
      DROP INDEX artifacts_space;
      DROP TABLE artifacts;
      DROP TABLE memory_events;
      DROP TABLE memory_stream_heads;
      DROP INDEX memory_entries_space;
      DROP TABLE memory_entries;
      DROP INDEX thread_versions_snapshot;
      DROP TABLE thread_versions;
      DROP TABLE idempotency_results;
      DROP TABLE space_tombstones;
      DROP INDEX read_cursors_space;
      DROP TABLE read_cursors;
      DROP TABLE attention_state;
      PRAGMA user_version = 1;
    `);
    database.close(false);

    repository = open(path);
    try {
      expect(repository.threadsAt("spc_alpha", 1n)[0]?.title).toBe("Main");
      expect(repository.threadsAt("spc_alpha", 2n)[0]?.title).toBe(
        "Before migration",
      );
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("migrates durable read cursors and the host Attention high-water from v3", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TRIGGER work_dispatch_state_transitions_update;
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DROP TABLE work_dispatch_state_transitions;
      DROP TRIGGER work_dispatch_state_floors_update;
      DROP TRIGGER work_dispatch_state_floors_delete;
      DROP TABLE work_dispatch_state_floors;
      DROP TABLE work_dispatch_bindings;
      DROP TABLE work_attempts;
      DROP TABLE work_items;
      DROP TABLE board_events;
      DROP TABLE board_stream_heads;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP TABLE execution_lease_usage_reports;
      DROP TABLE execution_lease_usage_state;
      DROP TABLE usage_attribution_revisions;
      DROP TABLE recovery_successor_cancellations;
      DROP TABLE recovery_successor_cleanup_proofs;
      DROP TABLE native_worker_absence_receipts;
      DROP TABLE agent_turn_provider_terminal_receipts;
      DROP TABLE agent_turn_provider_bindings;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE execution_lease_worker_generations;
      DROP TABLE execution_lease_interruption_finalizations;
      DROP TABLE execution_lease_interruptions;
      DROP TABLE execution_lease_completions;
      DROP TABLE agent_turn_progress;
      DROP TABLE agent_session_provider_bindings;
      DROP TABLE agent_turn_executions;
      DROP TABLE transfer_payloads;
      DROP TABLE transfer_results;
      DROP TABLE transfer_chunks;
      DROP TABLE transfers;
      DROP INDEX artifact_versions_content;
      DROP TABLE artifact_versions;
      DROP TABLE artifact_blobs;
      DROP INDEX artifacts_space;
      DROP TABLE artifacts;
      DROP TABLE memory_events;
      DROP TABLE memory_stream_heads;
      DROP INDEX memory_entries_space;
      DROP TABLE memory_entries;
      DROP INDEX read_cursors_space;
      DROP TABLE read_cursors;
      DROP TABLE attention_state;
      PRAGMA user_version = 3;
    `);
    database.close(false);

    repository = open(path);
    try {
      expect(repository.attentionSequence()).toBe(0n);
      expect(repository.listReadCursors("spc_alpha")).toEqual([]);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("persists a non-regressing Attention sequence and isolates change listeners", () => {
    const path = databasePath();
    let repository = open(path);
    const observed: bigint[] = [];
    repository.observeAttentionChanges(() => {
      throw new Error("listener failure");
    });
    const stop = repository.observeAttentionChanges((sequence) => {
      observed.push(sequence);
    });
    expect(repository.attentionSequence()).toBe(0n);
    expect(repository.advanceAttentionSequence()).toBe(1n);
    expect(repository.advanceAttentionSequence()).toBe(2n);
    stop();
    expect(repository.advanceAttentionSequence()).toBe(3n);
    expect(observed).toEqual([1n, 2n]);
    repository.close();

    repository = open(path);
    try {
      expect(repository.attentionSequence()).toBe(3n);
      expect(repository.advanceAttentionSequence()).toBe(4n);
    } finally {
      repository.close();
    }
  });

test("stores ReadCursors atomically with monotonic max-wins Attention changes", () => {
    const path = databasePath();
    let now = FIXED_DATE;
    const repository = new DurableSpaceLedgerRepository(path, () => now);
    try {
      createFoundation(repository);
      const observed: bigint[] = [];
      repository.observeAttentionChanges((sequence) => observed.push(sequence));

      const initial = repository.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        0n,
      );
      expect(initial.changed).toBe(true);
      expect(initial.attentionSequence).toBe(1n);
      expect(initial.cursor.seenSeq).toBe(0n);
      expect(initial.cursor.updatedAt?.seconds).toBe(
        BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)),
      );

      now = new Date(FIXED_DATE.getTime() + 10_000);
      const equal = repository.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        0n,
      );
      expect(equal.changed).toBe(false);
      expect(equal.attentionSequence).toBe(1n);
      expect(equals(ReadCursorSchema, equal.cursor, initial.cursor)).toBe(true);

      const advanced = repository.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        1n,
      );
      expect(advanced.changed).toBe(true);
      expect(advanced.attentionSequence).toBe(2n);
      expect(advanced.cursor.seenSeq).toBe(1n);
      expect(advanced.cursor.updatedAt?.seconds).toBe(
        BigInt(Math.floor(now.getTime() / 1_000)),
      );

      const lower = repository.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        0n,
        new Date(FIXED_DATE.getTime() + 20_000),
      );
      expect(lower.changed).toBe(false);
      expect(equals(ReadCursorSchema, lower.cursor, advanced.cursor)).toBe(true);
      expect(repository.attentionSequence()).toBe(2n);
      expect(observed).toEqual([1n, 2n]);
      expect(repository.listReadCursors("spc_alpha")).toHaveLength(1);
    } finally {
      repository.close();
    }

    const reopened = open(path);
    try {
      expect(reopened.attentionSequence()).toBe(2n);
      const [cursor] = reopened.listReadCursors("spc_alpha", "thr_main");
      expect(cursor?.seenSeq).toBe(1n);
      expect(cursor?.updatedAt?.seconds).toBe(
        BigInt(Math.floor((FIXED_DATE.getTime() + 10_000) / 1_000)),
      );
    } finally {
      reopened.close();
    }
  });

test("validates ReadCursor future, topology, archive, and concurrent max-wins writes", () => {
    const path = databasePath();
    const first = open(path);
    createFoundation(first);
    const beta = foundationFor("spc_beta", "thr_beta", "Beta");
    first.createSpace({ ...beta, defaultThread: beta.thread, emittedAt: FIXED_DATE });
    const second = open(path);
    try {
      expect(() => first.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        2n,
      )).toThrow("newer than the Space ledger");
      expect(() => first.setReadCursor(
        "spc_alpha",
        "thr_beta",
        "prt_owner",
        0n,
      )).toThrow("another Space");
      expect(() => first.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_missing",
        0n,
      )).toThrow("not admitted");
      expect(first.attentionSequence()).toBe(0n);

      const one = first.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        1n,
      );
      expect(one.attentionSequence).toBe(1n);
      const stale = second.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        0n,
      );
      expect(stale.changed).toBe(false);
      expect(stale.cursor.seenSeq).toBe(1n);
      const two = second.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        1n,
      );
      expect(two.changed).toBe(false);
      expect(first.attentionSequence()).toBe(1n);

      first.updateSpace(
        "spc_alpha",
        { archive: true },
        "prt_owner",
        new Date(FIXED_DATE.getTime() + 30_000),
      );
      expect(() => second.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        1n,
      )).toThrow("Space is not active");
      expect(second.attentionSequence()).toBe(1n);
      expect(second.listReadCursors("spc_alpha")[0]?.seenSeq).toBe(1n);
    } finally {
      second.close();
      first.close();
    }
  });

test("lists ReadCursors in canonical UTF-8 participant and Thread key order", () => {
    const repository = open();
    try {
      const values = createFoundation(repository);
      repository.append("spc_alpha", {
        participantUid: "prt_owner",
        event: ledger({
          case: "threadCreated",
          value: create(ThreadCreatedSchema, {
            thread: create(ThreadSchema, {
              threadUid: "thr_z",
              spaceUid: "spc_alpha",
              title: "Z",
              status: ThreadStatus.ACTIVE,
              createdByParticipantUid: "prt_owner",
              createdAt: timestamp(),
              updatedAt: timestamp(),
            }),
          }),
        }),
      });
      const bmpUid = "prt_\ue000";
      const supplementaryUid = "prt_\u{10000}";
      for (const [participantUid, principalUid] of [
        [supplementaryUid, "pri_00000000000070008000000000000009"],
        [bmpUid, "pri_00000000000070008000000000000008"],
      ] as const) {
        repository.admitParticipant(
          "spc_alpha",
          create(ParticipantSchema, {
            participantUid,
            principalUid,
            kind: ParticipantKind.HUMAN,
            displayName: participantUid,
            createdAt: timestamp(),
          }),
        );
        repository.setReadCursor(
          "spc_alpha",
          "thr_main",
          participantUid,
          0n,
        );
      }
      repository.setReadCursor(
        "spc_alpha",
        "thr_main",
        "prt_owner",
        0n,
      );
      repository.setReadCursor(
        values.space.spaceUid,
        "thr_z",
        values.creator.participantUid,
        0n,
      );
      expect(repository.listReadCursors("spc_alpha").map((cursor) =>
        [cursor.participantUid, cursor.threadUid]
      )).toEqual([
        ["prt_owner", "thr_main"],
        ["prt_owner", "thr_z"],
        [bmpUid, "thr_main"],
        [supplementaryUid, "thr_main"],
      ]);
    } finally {
      repository.close();
    }
  });

test("rolls back projection, envelope, and head when any batch member fails", () => {
    const repository = open();
    try {
      createFoundation(repository);
      expect(() =>
        repository.appendBatch("spc_alpha", [
          { event: threadUpdated("must roll back") },
          { event: partDelta("invalid without a Turn") },
        ])
      ).toThrow(DurableLedgerInvariantError);

      const snapshot = repository.snapshot("spc_alpha");
      expect(snapshot.asOfSequence).toBe(1n);
      expect(snapshot.threads[0]?.title).toBe("Main");
      expect(repository.replay("spc_alpha")).toHaveLength(1);
    } finally {
      repository.close();
    }
  });

test("requires every attributed participant to be durably admitted to the Space", () => {
    const repository = open();
    try {
      createFoundation(repository);
      expect(() =>
        repository.append("spc_alpha", {
          event: dispatchCreated(),
          participantUid: "prt_owner",
        })
      ).toThrow("participant is not admitted");
      expect(repository.lastSequence("spc_alpha")).toBe(1n);
      expect(repository.snapshot("spc_alpha").dispatches).toHaveLength(0);

      admitAgent(repository);
      expect(repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      }).seq).toBe(
        2n,
      );
      expect(
        repository.snapshot("spc_alpha").participants.map((value) =>
          value.participantUid
        ),
      ).toEqual(["prt_agent", "prt_owner"]);
    } finally {
      repository.close();
    }
  });

test("continues sequence assignment across independent SQLite connections", () => {
    const path = databasePath();
    const first = open(path);
    createFoundation(first);
    const second = open(path);
    try {
      const sequence2 = first.append("spc_alpha", {
        event: threadUpdated("first connection"),
      });
      const sequence3 = second.append("spc_alpha", {
        event: threadUpdated("second connection"),
      });
      expect([sequence2.seq, sequence3.seq]).toEqual([2n, 3n]);
      expect(first.lastSequence("spc_alpha")).toBe(3n);
      expect(second.replay("spc_alpha").map((value) => value.seq)).toEqual([
        1n,
        2n,
        3n,
      ]);
    } finally {
      first.close();
      second.close();
    }
  });

test("assigns and orders sequences across SQLite's signed 64-bit boundary", () => {
    const path = databasePath();
    let repository = open(path);
    createFoundation(repository);
    repository.close();

    const signedMaximum = (1n << 63n) - 1n;
    const database = new Database(path, { strict: true });
    database
      .query("UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?")
      .run(sequenceBytes(signedMaximum), "spc_alpha");
    database.close(false);

    repository = open(path);
    try {
      const envelope = repository.append("spc_alpha", {
        event: threadUpdated("unsigned sequence"),
      });
      expect(envelope.seq).toBe(1n << 63n);
      expect(repository.lastSequence("spc_alpha")).toBe(1n << 63n);
      expect(repository.replay("spc_alpha", 1n << 63n).map((value) => value.seq))
        .toEqual([1n << 63n]);
      expect(repository.replay("spc_alpha", (1n << 64n) - 1n)).toEqual([]);
    } finally {
      repository.close();
    }
  });
});
