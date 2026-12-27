import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  admitAgent,
  createFoundation,
  databasePath,
  ledger,
  open,
  sequenceBytes,
  tamperImmutableRow,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("pins Ask temporal tables to one WAL snapshot during resolution", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_temporal_snapshot",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Pin history?",
            allowsFreeText: true,
            createdAt: timestamp(20n),
          }),
        }),
      }),
    });
    const boundary = repository.lastSequence("spc_alpha");
    const writer = open(path);
    const snapshotReader = new Database(path, { strict: true });
    try {
      const pinned = snapshotReader.transaction(() => {
        const before = snapshotReader.query(
          `SELECT seq FROM space_ledger
           WHERE space_uid = ? ORDER BY seq DESC LIMIT 1`,
        ).get("spc_alpha") as { seq: Uint8Array };
        writer.append("spc_alpha", {
          participantUid: "prt_owner",
          event: ledger({
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: "ask_temporal_snapshot",
              state: AskState.ANSWERED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "answer",
                  value: create(AskAnswerSchema, {
                    text: "after snapshot",
                    answeringParticipantUid: "prt_owner",
                    committedMode: AnswerCommitMode.FORK_RESUME,
                  }),
                },
                resolvedAt: timestamp(21n),
              }),
            }),
          }),
        });
        const pendingCount = (snapshotReader.query(
          `SELECT COUNT(*) AS count
           FROM pending_ask_capacity WHERE space_uid = ?`,
        ).get("spc_alpha") as { count: number }).count;
        const temporalCount = (snapshotReader.query(
          `SELECT COUNT(*) AS count
           FROM ask_temporal_memberships WHERE space_uid = ?`,
        ).get("spc_alpha") as { count: number }).count;
        const after = snapshotReader.query(
          `SELECT seq FROM space_ledger
           WHERE space_uid = ? ORDER BY seq DESC LIMIT 1`,
        ).get("spc_alpha") as { seq: Uint8Array };
        return { before, after, pendingCount, temporalCount };
      }).deferred();
      expect(pinned.before).toEqual(pinned.after);
      expect(pinned.pendingCount).toBe(1);
      expect(pinned.temporalCount).toBe(0);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: boundary,
        states: [AskState.PENDING, AskState.ANSWERED],
        limit: 2,
      }).map((ask) => [ask.askUid, ask.state])).toEqual([
        ["ask_temporal_snapshot", AskState.PENDING],
      ]);
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: writer.lastSequence("spc_alpha"),
        states: [AskState.ANSWERED],
        limit: 2,
      }).map((ask) => ask.askUid)).toEqual(["ask_temporal_snapshot"]);
    } finally {
      snapshotReader.close(false);
      writer.close();
      repository.close();
    }
  });

test("bounds and rejects online orphan Ask temporal memberships", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_temporal_orphan_source",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Orphans?",
            allowsFreeText: true,
            createdAt: timestamp(20n),
          }),
        }),
      }),
    });
    repository.append("spc_alpha", {
      participantUid: "prt_owner",
      event: ledger({
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: "ask_temporal_orphan_source",
          state: AskState.ANSWERED,
          resolution: create(AskResolutionSchema, {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                text: "canonical",
                answeringParticipantUid: "prt_owner",
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(21n),
          }),
        }),
      }),
    });
    const resolved = repository.lastSequence("spc_alpha");
    const injection = new Database(path, { strict: true });
    injection.exec("PRAGMA foreign_keys = OFF");
    const insert = injection.query(
      `INSERT INTO ask_temporal_memberships(
         space_uid, state, node_level, node_start,
         raised_seq, ask_uid, version_valid_from_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < 128; index += 1) {
      insert.run(
        "spc_alpha",
        AskState.CANCELLED,
        0,
        sequenceBytes(resolved),
        sequenceBytes(0n),
        `ask_temporal_orphan_${index.toString().padStart(3, "0")}`,
        sequenceBytes(resolved),
      );
    }
    injection.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: resolved,
      states: [AskState.CANCELLED],
      limit: 2,
    })).toThrow("Ask temporal membership has no query version");
    repository.close();
  });

test("rejects tampered Ask temporal memberships online and on restart", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_temporal_tamper",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Tamper?",
            allowsFreeText: true,
            createdAt: timestamp(20n),
          }),
        }),
      }),
    });
    repository.append("spc_alpha", {
      participantUid: "prt_owner",
      event: ledger({
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: "ask_temporal_tamper",
          state: AskState.ANSWERED,
          resolution: create(AskResolutionSchema, {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                text: "canonical",
                answeringParticipantUid: "prt_owner",
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(21n),
          }),
        }),
      }),
    });
    const resolved = repository.lastSequence("spc_alpha");
    const injection = new Database(path, { strict: true });
    injection.query(
      `INSERT INTO ask_temporal_memberships(
         space_uid, state, node_level, node_start,
         raised_seq, ask_uid, version_valid_from_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "spc_alpha",
      AskState.CANCELLED,
      0,
      sequenceBytes(resolved),
      sequenceBytes(resolved - 1n),
      "ask_temporal_tamper",
      sequenceBytes(resolved),
    );
    injection.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: resolved,
      states: [AskState.CANCELLED],
      limit: 2,
    })).toThrow("Ask temporal membership identity is inconsistent");
    repository.close();

    tamperImmutableRow(
      path,
      "ask_temporal_memberships_delete",
      `DELETE FROM ask_temporal_memberships
       WHERE space_uid = 'spc_alpha'
         AND state = ${AskState.ANSWERED}
       LIMIT 1`,
    );
    expect(() => open(path)).toThrow(
      "Ask temporal memberships are inconsistent with Ask versions",
    );
  });

test("rejects a tampered historical Ask query version on restart", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_query_tamper",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Stay exact?",
            allowsFreeText: true,
            createdAt: timestamp(8n),
          }),
        }),
      }),
    });
    repository.close();

    tamperImmutableRow(
      path,
      "ask_versions_update",
      "UPDATE ask_versions SET state = 2 WHERE ask_uid = 'ask_query_tamper'",
    );
    expect(() => open(path)).toThrow(
      "Ask query projection is inconsistent with the Space ledger",
    );
  });

test("rejects an injected Ask query version before returning online truth", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_query_injected",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Reject sidecars?",
            allowsFreeText: true,
            createdAt: timestamp(8n),
          }),
        }),
      }),
    });
    const database = new Database(path, { strict: true });
    const message = (database.query(
      "SELECT message FROM asks WHERE ask_uid = 'ask_query_injected'",
    ).get() as { message: Uint8Array }).message;
    const injected = fromBinary(AskSchema, message);
    injected.state = AskState.ANSWERED;
    injected.resolution = create(AskResolutionSchema, {
      outcome: {
        case: "answer",
        value: create(AskAnswerSchema, {
          text: "forged",
          answeringParticipantUid: "prt_owner",
          committedMode: AnswerCommitMode.FORK_RESUME,
        }),
      },
      resolvedAt: timestamp(9n),
    });
    database.query(
      `INSERT INTO ask_versions(
         space_uid, ask_uid, raised_seq, state,
         valid_from_seq, message
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "spc_alpha",
      "ask_query_injected",
      sequenceBytes(2n),
      AskState.ANSWERED,
      sequenceBytes(1n),
      toBinary(AskSchema, injected),
    );
    database.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: 2n,
      states: [AskState.PENDING],
      limit: 2,
    })).toThrow("stored Ask query version has no canonical source event");
    repository.close();
  });

test("bounds exact-head pending Ask reads by the witnessed capacity set", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    const raise = (askUid: string, offset: bigint) =>
      repository.append("spc_alpha", {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid,
              spaceUid: "spc_alpha",
              askingParticipantUid: "prt_agent",
              threadUid: "thr_main",
              state: AskState.PENDING,
              prompt: "Still pending?",
              allowsFreeText: true,
              createdAt: timestamp(offset),
            }),
          }),
        }),
      });
    const resolve = (askUid: string, offset: bigint) =>
      repository.append("spc_alpha", {
        participantUid: "prt_owner",
        event: ledger({
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid,
            state: AskState.ANSWERED,
            resolution: create(AskResolutionSchema, {
              outcome: {
                case: "answer",
                value: create(AskAnswerSchema, {
                  text: "done",
                  answeringParticipantUid: "prt_owner",
                  committedMode: AnswerCommitMode.FORK_RESUME,
                }),
              },
              resolvedAt: timestamp(offset),
            }),
          }),
        }),
      });
    raise("ask_stale_history", 8n);
    resolve("ask_stale_history", 9n);
    raise("ask_live_z", 10n);
    raise("ask_live_a", 11n);
    const currentHead = repository.lastSequence("spc_alpha");

    tamperImmutableRow(
      path,
      "ask_versions_update",
      `UPDATE ask_versions
       SET message = X'00'
       WHERE ask_uid = 'ask_stale_history' AND state = 1`,
    );
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentHead,
      states: [AskState.PENDING],
      limit: 3,
    }).map((ask) => ask.askUid)).toEqual(["ask_live_z", "ask_live_a"]);
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentHead,
      states: [AskState.PENDING],
      afterRaisedSequence: 4n,
      afterAskUid: "ask_live_z",
      limit: 3,
    }).map((ask) => ask.askUid)).toEqual(["ask_live_a"]);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: 2n,
      states: [AskState.PENDING],
      limit: 3,
    })).toThrow("stored Ask query version is invalid");

    const inspection = new Database(path, { strict: true });
    const plan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT ask_uid
       FROM pending_ask_capacity
       WHERE space_uid = ?
       ORDER BY ask_uid COLLATE BINARY
       LIMIT ?`,
    ).all("spc_alpha", 101) as Array<{ detail: string }>;
    expect(plan.map(({ detail }) => detail).join("\n"))
      .toContain("pending_ask_capacity_space");
    const tailPlan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT seq FROM space_ledger
       WHERE space_uid = ? ORDER BY seq DESC LIMIT 1`,
    ).all("spc_alpha") as Array<{ detail: string }>;
    expect(tailPlan.map(({ detail }) => detail).join("\n"))
      .toContain("PRIMARY KEY (space_uid=?)");
    const witnessPlan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT source_seq, pending_count, inventory_sha256
       FROM pending_ask_inventory_history
       WHERE space_uid = ? ORDER BY source_seq DESC LIMIT 1`,
    ).all("spc_alpha") as Array<{ detail: string }>;
    expect(witnessPlan.map(({ detail }) => detail).join("\n"))
      .toContain("PRIMARY KEY (space_uid=?)");
    const pendingVersionPlan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT ask_uid, raised_seq, state, valid_from_seq, message
       FROM ask_versions
       WHERE space_uid = ? AND ask_uid = ? AND state = ?`,
    ).all(
      "spc_alpha",
      "ask_live_z",
      AskState.PENDING,
    ) as Array<{ detail: string }>;
    expect(pendingVersionPlan.map(({ detail }) => detail).join("\n"))
      .toContain("PRIMARY KEY (space_uid=? AND ask_uid=?)");
    const terminalPlan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT ask_uid, raised_seq, state, valid_from_seq, message
       FROM ask_versions
       WHERE ask_uid = ? AND state != ?`,
    ).all("ask_live_z", AskState.PENDING) as Array<{ detail: string }>;
    expect(terminalPlan.map(({ detail }) => detail).join("\n"))
      .toContain("ask_versions_terminal");
    inspection.query(
      "DELETE FROM pending_ask_capacity WHERE ask_uid = ?",
    ).run("ask_live_a");
    inspection.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentHead,
      states: [AskState.PENDING],
      limit: 3,
    })).toThrow("pending Ask inventory disagrees with its canonical witness");
    expect(() => raise("ask_after_inventory_delete", 12n))
      .toThrow("pending Ask inventory disagrees with its canonical witness");
    expect(repository.lastSequence("spc_alpha")).toBe(currentHead);
    const inject = new Database(path, { strict: true });
    inject.query(
      `INSERT INTO pending_ask_capacity(ask_uid, space_uid)
       VALUES (?, ?)`,
    ).run("ask_live_a", "spc_alpha");
    inject.query(
      `INSERT INTO pending_ask_capacity(ask_uid, space_uid)
       VALUES (?, ?)`,
    ).run("ask_stale_history", "spc_alpha");
    inject.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentHead,
      states: [AskState.PENDING],
      limit: 3,
    })).toThrow("pending Ask inventory disagrees with its canonical witness");
    expect(() => raise("ask_after_inventory_insert", 13n))
      .toThrow("pending Ask inventory disagrees with its canonical witness");
    expect(repository.lastSequence("spc_alpha")).toBe(currentHead);
    repository.close();
  });

test("pins current pending Ask truth to one WAL read snapshot", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_snapshot_pending",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Pin me?",
            allowsFreeText: true,
            createdAt: timestamp(8n),
          }),
        }),
      }),
    });
    const reader = new Database(path, { strict: true });
    const pinned = reader.transaction(() => {
      const before = reader.query(
        `SELECT seq FROM space_ledger
         WHERE space_uid = ? ORDER BY seq DESC LIMIT 1`,
      ).get("spc_alpha") as { seq: Uint8Array };
      repository.append("spc_alpha", {
        participantUid: "prt_owner",
        event: ledger({
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: "ask_snapshot_pending",
            state: AskState.ANSWERED,
            resolution: create(AskResolutionSchema, {
              outcome: {
                case: "answer",
                value: create(AskAnswerSchema, {
                  text: "resolved",
                  answeringParticipantUid: "prt_owner",
                  committedMode: AnswerCommitMode.FORK_RESUME,
                }),
              },
              resolvedAt: timestamp(9n),
            }),
          }),
        }),
      });
      const pendingCount = (reader.query(
        `SELECT COUNT(*) AS count
         FROM pending_ask_capacity WHERE space_uid = ?`,
      ).get("spc_alpha") as { count: number }).count;
      const witnessCount = (reader.query(
        `SELECT pending_count
         FROM pending_ask_inventory_history
         WHERE space_uid = ? ORDER BY source_seq DESC LIMIT 1`,
      ).get("spc_alpha") as { pending_count: number }).pending_count;
      const after = reader.query(
        `SELECT seq FROM space_ledger
         WHERE space_uid = ? ORDER BY seq DESC LIMIT 1`,
      ).get("spc_alpha") as { seq: Uint8Array };
      return { before, after, pendingCount, witnessCount };
    }).deferred();
    expect(pinned.after).toEqual(pinned.before);
    expect(pinned.pendingCount).toBe(1);
    expect(pinned.witnessCount).toBe(1);
    reader.close(false);
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: repository.lastSequence("spc_alpha"),
      states: [AskState.PENDING],
      limit: 2,
    })).toEqual([]);
    repository.close();
  });

test("uses the canonical ledger tail when the mutable head cache is rewound", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_rewound_head",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Historical?",
            allowsFreeText: true,
            createdAt: timestamp(8n),
          }),
        }),
      }),
    });
    repository.append("spc_alpha", {
      participantUid: "prt_owner",
      event: ledger({
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: "ask_rewound_head",
          state: AskState.ANSWERED,
          resolution: create(AskResolutionSchema, {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                text: "resolved",
                answeringParticipantUid: "prt_owner",
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(9n),
          }),
        }),
      }),
    });
    const inspection = new Database(path, { strict: true });
    inspection.query(
      "UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(2n), "spc_alpha");
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: 2n,
      states: [AskState.PENDING],
      limit: 2,
    }).map((ask) => ask.askUid)).toEqual(["ask_rewound_head"]);
    inspection.query(
      "UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(4n), "spc_alpha");
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: 4n,
      states: [AskState.PENDING],
      limit: 2,
    })).toThrow("snapshot sequence is newer");
    inspection.query(
      "UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(3n), "spc_alpha");
    inspection.close(false);
    repository.close();
  });
});
