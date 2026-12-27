import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  toBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskCancellationSchema,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DurableAskCapacityError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  FIXED_DATE,
  admitAgent,
  createFoundation,
  databasePath,
  foundationFor,
  ledger,
  open,
  tamperImmutableRow,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("keeps archived Ask history readable but rejects tombstoned Spaces", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_archive_visibility",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Retained?",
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
          askUid: "ask_archive_visibility",
          state: AskState.ANSWERED,
          resolution: create(AskResolutionSchema, {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                text: "retained",
                answeringParticipantUid: "prt_owner",
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(9n),
          }),
        }),
      }),
    });
    repository.updateSpace(
      "spc_alpha",
      { archive: true },
      "prt_owner",
      FIXED_DATE,
    );
    const archivedHead = repository.lastSequence("spc_alpha");
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: archivedHead,
      states: [AskState.ANSWERED],
      limit: 2,
    }).map((ask) => ask.askUid)).toEqual(["ask_archive_visibility"]);
    const tombstone = new Database(path, { strict: true });
    tombstone.query(
      "INSERT INTO space_tombstones(space_uid, deleted_at) VALUES (?, ?)",
    ).run(
      "spc_alpha",
      toBinary(TimestampSchema, timestamp(10n)),
    );
    tombstone.close(false);
    expect(() => repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: archivedHead,
      states: [AskState.ANSWERED],
      limit: 2,
    })).toThrow("Space does not exist");
    repository.close();
  });

test("rejects rewritten pending Ask inventory history on restart", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_inventory_tamper",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Retain me?",
            allowsFreeText: true,
            createdAt: timestamp(8n),
          }),
        }),
      }),
    });
    repository.close();
    tamperImmutableRow(
      path,
      "pending_ask_inventory_history_update",
      `UPDATE pending_ask_inventory_history
       SET pending_count = 0
       WHERE space_uid = 'spc_alpha'`,
    );
    expect(() => open(path)).toThrow(
      "pending Ask inventory history is inconsistent with the Space ledger",
    );
  });

test("prevents cross-Space deletion from laundering the Host Ask cap", () => {
    const path = databasePath();
    const limits = {
      maxPendingAsksPerSpace: 2,
      maxPendingAsksHostWide: 2,
      maxAskPageSize: 10,
    };
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { askStorageLimits: limits },
    );
    const raise = (
      spaceUid: string,
      threadUid: string,
      askUid: string,
    ) =>
      repository.append(spaceUid, {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid,
              spaceUid,
              threadUid,
              askingParticipantUid: "prt_owner",
              state: AskState.PENDING,
              prompt: "Host capacity?",
              allowsFreeText: true,
              createdAt: timestamp(),
            }),
          }),
        }),
      });
    for (const [spaceUid, threadUid, name] of [
      ["spc_alpha", "thr_alpha", "Alpha"],
      ["spc_beta", "thr_beta", "Beta"],
      ["spc_gamma", "thr_gamma", "Gamma"],
    ] as const) {
      const values = foundationFor(spaceUid, threadUid, name);
      repository.createSpace({
        ...values,
        defaultThread: values.thread,
        emittedAt: FIXED_DATE,
      });
    }
    raise("spc_alpha", "thr_alpha", "ask_host_alpha");
    raise("spc_beta", "thr_beta", "ask_host_beta");
    const gammaHead = repository.lastSequence("spc_gamma");
    const tamper = new Database(path, { strict: true });
    tamper.query(
      "DELETE FROM pending_ask_capacity WHERE ask_uid = ?",
    ).run("ask_host_alpha");
    tamper.close(false);
    expect(() => raise("spc_gamma", "thr_gamma", "ask_host_gamma"))
      .toThrow("pending Host Ask inventory disagrees with its canonical witness");
    expect(repository.lastSequence("spc_gamma")).toBe(gammaHead);
    repository.close();
  });

test("uses UTF-8 order for pending Ask witnesses across restart", () => {
    const path = databasePath();
    const repository = open(path);
    const values = createFoundation(repository);
    for (const askUid of ["ask_\u{10000}", "ask_\uE000"]) {
      repository.append("spc_alpha", {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid,
              spaceUid: "spc_alpha",
              threadUid: values.thread.threadUid,
              askingParticipantUid: values.creator.participantUid,
              state: AskState.PENDING,
              prompt: "Unicode witness?",
              allowsFreeText: true,
              createdAt: timestamp(),
            }),
          }),
        }),
      });
    }
    repository.close();
    const reopened = open(path);
    expect(reopened.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: reopened.lastSequence("spc_alpha"),
      states: [AskState.PENDING],
      limit: 3,
    })).toHaveLength(2);
    reopened.close();
  });

test("enforces pending Ask caps atomically and audits lowered limits on restart", () => {
    const path = databasePath();
    const limits = {
      maxPendingAsksPerSpace: 1,
      maxPendingAsksHostWide: 2,
      maxAskPageSize: 10,
    };
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { askStorageLimits: limits },
    );
    const raise = (
      spaceUid: string,
      threadUid: string,
      askUid: string,
    ) =>
      repository.append(spaceUid, {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid,
              spaceUid,
              threadUid,
              askingParticipantUid: "prt_owner",
              state: AskState.PENDING,
              prompt: "Capacity?",
              allowsFreeText: true,
              createdAt: timestamp(),
            }),
          }),
        }),
      });
    try {
      for (const [spaceUid, threadUid, name] of [
        ["spc_alpha", "thr_alpha", "Alpha"],
        ["spc_beta", "thr_beta", "Beta"],
        ["spc_gamma", "thr_gamma", "Gamma"],
      ] as const) {
        const values = foundationFor(spaceUid, threadUid, name);
        repository.createSpace({
          ...values,
          defaultThread: values.thread,
          emittedAt: FIXED_DATE,
        });
      }
      raise("spc_alpha", "thr_alpha", "ask_alpha");
      const alphaBefore = repository.lastSequence("spc_alpha");
      expect(() =>
        raise("spc_alpha", "thr_alpha", "ask_alpha_overflow")
      ).toThrow(DurableAskCapacityError);
      expect(repository.lastSequence("spc_alpha")).toBe(alphaBefore);
      expect(repository.snapshot("spc_alpha").asks.some((ask) =>
        ask.askUid === "ask_alpha_overflow"
      )).toBe(false);

      raise("spc_beta", "thr_beta", "ask_beta");
      const gammaBefore = repository.lastSequence("spc_gamma");
      expect(() =>
        raise("spc_gamma", "thr_gamma", "ask_gamma")
      ).toThrow("max_pending_asks_host_wide");
      expect(repository.lastSequence("spc_gamma")).toBe(gammaBefore);

      repository.append("spc_alpha", {
        event: ledger({
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: "ask_alpha",
            state: AskState.CANCELLED,
            resolution: create(AskResolutionSchema, {
              outcome: {
                case: "cancellation",
                value: create(AskCancellationSchema, {
                  reason: "capacity released",
                }),
              },
              resolvedAt: timestamp(1n),
            }),
          }),
        }),
      });
      raise("spc_gamma", "thr_gamma", "ask_gamma");
      expect(repository.askStorageLimits()).toEqual(limits);
      repository.close();

      const downgraded = new Database(path, { strict: true });
      downgraded.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        PRAGMA user_version = 60;
      `);
      downgraded.close(false);
      const migrated = new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { askStorageLimits: limits },
      );
      migrated.close();
      const migrationCheck = new Database(path, {
        readonly: true,
        strict: true,
      });
      expect(migrationCheck.query(
        "SELECT ask_uid, space_uid FROM pending_ask_capacity ORDER BY ask_uid",
      ).all()).toEqual([
        { ask_uid: "ask_beta", space_uid: "spc_beta" },
        { ask_uid: "ask_gamma", space_uid: "spc_gamma" },
      ]);
      expect((migrationCheck.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version).toBe(87);
      expect(migrationCheck.query(
        `SELECT space_uid, pending_count
         FROM pending_ask_inventory_history
         ORDER BY space_uid, source_seq`,
      ).all()).toEqual([
        { space_uid: "spc_alpha", pending_count: 1 },
        { space_uid: "spc_alpha", pending_count: 0 },
        { space_uid: "spc_beta", pending_count: 1 },
        { space_uid: "spc_gamma", pending_count: 1 },
      ]);
      expect(migrationCheck.query(
        `SELECT pending_count
         FROM pending_ask_host_inventory_history
         ORDER BY revision`,
      ).all()).toEqual([
        { pending_count: 1 },
        { pending_count: 0 },
        { pending_count: 1 },
        { pending_count: 2 },
      ]);
      migrationCheck.close(false);

      expect(() =>
        new DurableSpaceLedgerRepository(
          path,
          () => FIXED_DATE,
          {
            askStorageLimits: {
              ...limits,
              maxPendingAsksHostWide: 1,
            },
          },
        )
      ).toThrow("max_pending_asks_host_wide");
    } finally {
      try {
        repository.close();
      } catch {
        // The restart-capacity assertion closes the original first.
      }
    }
  });

test("validates Ask limits and pins pending and temporal schema", () => {
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath(),
        () => FIXED_DATE,
        {
          askStorageLimits: {
            maxPendingAsksPerSpace: 2,
            maxPendingAsksHostWide: 1,
            maxAskPageSize: 10,
          },
        },
      )
    ).toThrow("Ask storage limits are invalid");

    for (
      const [objectKind, objectName, expected] of [
        [
          "TRIGGER",
          "pending_ask_capacity_update",
          "pending Ask capacity trigger is invalid",
        ],
        [
          "INDEX",
          "pending_ask_capacity_space",
          "pending Ask capacity index is invalid",
        ],
        [
          "TRIGGER",
          "pending_ask_inventory_history_update",
          "pending Ask inventory trigger",
        ],
        [
          "TRIGGER",
          "pending_ask_inventory_history_delete",
          "pending Ask inventory trigger",
        ],
        [
          "TRIGGER",
          "pending_ask_host_inventory_history_update",
          "pending Host Ask inventory trigger",
        ],
        [
          "TRIGGER",
          "pending_ask_host_inventory_history_delete",
          "pending Host Ask inventory trigger",
        ],
        [
          "TRIGGER",
          "ask_temporal_memberships_update",
          "Ask temporal membership trigger",
        ],
        [
          "TRIGGER",
          "ask_temporal_memberships_delete",
          "Ask temporal membership trigger",
        ],
      ] as const
    ) {
      const path = databasePath();
      const repository = open(path);
      repository.close();
      const tamper = new Database(path, { strict: true });
      tamper.exec(`DROP ${objectKind} ${objectName}`);
      tamper.close(false);
      expect(() => open(path)).toThrow(expected);
    }

    const weakenedPath = databasePath();
    const repository = open(weakenedPath);
    repository.close();
    const weakened = new Database(weakenedPath, { strict: true });
    weakened.exec(`
      DROP TRIGGER pending_ask_inventory_history_update;
      DROP TRIGGER pending_ask_inventory_history_delete;
      DROP TABLE pending_ask_inventory_history;
      CREATE TABLE pending_ask_inventory_history (
        space_uid TEXT,
        source_seq BLOB,
        pending_count INTEGER,
        inventory_sha256 BLOB
      );
      CREATE TRIGGER pending_ask_inventory_history_update
      BEFORE UPDATE ON pending_ask_inventory_history BEGIN
        SELECT RAISE(ABORT, 'Pending Ask inventory history is immutable');
      END;
      CREATE TRIGGER pending_ask_inventory_history_delete
      BEFORE DELETE ON pending_ask_inventory_history BEGIN
        SELECT RAISE(ABORT, 'Pending Ask inventory history is append-only');
      END;
    `);
    weakened.close(false);
    expect(() => open(weakenedPath)).toThrow(
      "pending Ask inventory history table is invalid",
    );

    const weakenedHostPath = databasePath();
    const hostRepository = open(weakenedHostPath);
    hostRepository.close();
    const weakenedHost = new Database(weakenedHostPath, { strict: true });
    weakenedHost.exec(`
      DROP TRIGGER pending_ask_host_inventory_history_update;
      DROP TRIGGER pending_ask_host_inventory_history_delete;
      DROP TABLE pending_ask_host_inventory_history;
      CREATE TABLE pending_ask_host_inventory_history (
        revision INTEGER,
        source_space_uid TEXT,
        source_seq BLOB,
        pending_count INTEGER,
        inventory_sha256 BLOB
      );
      CREATE TRIGGER pending_ask_host_inventory_history_update
      BEFORE UPDATE ON pending_ask_host_inventory_history BEGIN
        SELECT RAISE(ABORT, 'Pending Host Ask inventory history is immutable');
      END;
      CREATE TRIGGER pending_ask_host_inventory_history_delete
      BEFORE DELETE ON pending_ask_host_inventory_history BEGIN
        SELECT RAISE(ABORT, 'Pending Host Ask inventory history is append-only');
      END;
    `);
    weakenedHost.close(false);
    expect(() => open(weakenedHostPath)).toThrow(
      "pending Host Ask inventory history table is invalid",
    );

    const weakenedTemporalPath = databasePath();
    const temporalRepository = open(weakenedTemporalPath);
    temporalRepository.close();
    const weakenedTemporal = new Database(weakenedTemporalPath, {
      strict: true,
    });
    weakenedTemporal.exec(`
      DROP TRIGGER ask_temporal_memberships_update;
      DROP TRIGGER ask_temporal_memberships_delete;
      DROP TABLE ask_temporal_memberships;
      CREATE TABLE ask_temporal_memberships (
        space_uid TEXT,
        state INTEGER,
        node_level INTEGER,
        node_start BLOB,
        raised_seq BLOB,
        ask_uid TEXT,
        version_valid_from_seq BLOB
      );
      CREATE TRIGGER ask_temporal_memberships_update
      BEFORE UPDATE ON ask_temporal_memberships BEGIN
        SELECT RAISE(ABORT, 'Ask temporal membership is immutable');
      END;
      CREATE TRIGGER ask_temporal_memberships_delete
      BEFORE DELETE ON ask_temporal_memberships BEGIN
        SELECT RAISE(ABORT, 'Ask temporal membership is append-only');
      END;
    `);
    weakenedTemporal.close(false);
    expect(() => open(weakenedTemporalPath)).toThrow(
      "Ask temporal membership table is invalid",
    );
  });
});
