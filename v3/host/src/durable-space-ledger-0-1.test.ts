import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskCancellationSchema,
  AskExpirySchema,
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
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("bounds arbitrary H2 Ask probes independently of retained history", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    const askUids = Array.from(
      { length: 64 },
      (_, index) => `ask_temporal_${index.toString().padStart(3, "0")}`,
    );
    for (const [index, askUid] of askUids.entries()) {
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
              prompt: "Temporal?",
              allowsFreeText: true,
              createdAt: timestamp(BigInt(20 + index)),
            }),
          }),
        }),
      });
    }
    const pendingBoundary = repository.lastSequence("spc_alpha");
    for (const [index, askUid] of askUids.entries()) {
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
                  text: "resolved",
                  answeringParticipantUid: "prt_owner",
                  committedMode: AnswerCommitMode.FORK_RESUME,
                }),
              },
              resolvedAt: timestamp(BigInt(100 + index)),
            }),
          }),
        }),
      });
    }
    const currentBoundary = repository.lastSequence("spc_alpha");

    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: pendingBoundary,
      states: [AskState.ANSWERED],
      limit: 4,
    })).toEqual([]);

    const historicalPending = repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: pendingBoundary,
      states: [AskState.PENDING],
      limit: 4,
    });
    expect(historicalPending.map((ask) => ask.askUid))
      .toEqual(askUids.slice(0, 4));
    expect(
      repository.conversationAt("spc_alpha", pendingBoundary).asks
        .filter(({ ask }) => ask.state === AskState.PENDING)
        .map(({ ask }) => ask.askUid)
        .slice(0, 4),
    ).toEqual(historicalPending.map((ask) => ask.askUid));

    const currentAnswered = repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentBoundary,
      states: [AskState.ANSWERED],
      limit: 4,
    });
    expect(currentAnswered.map((ask) => ask.askUid))
      .toEqual(askUids.slice(0, 4));
    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: currentBoundary,
      states: [AskState.ANSWERED],
      afterRaisedSequence: currentAnswered[2]!.raisedSeq,
      afterAskUid: currentAnswered[2]!.askUid,
      limit: 4,
    }).map((ask) => ask.askUid)).toEqual(askUids.slice(3, 7));

    expect(repository.listAsksAt({
      spaceUid: "spc_alpha",
      asOfSequence: pendingBoundary,
      states: [AskState.PENDING, AskState.ANSWERED],
      limit: 4,
    }).map((ask) => ask.askUid)).toEqual(askUids.slice(0, 4));

    const inspection = new Database(path, {
      readonly: true,
      strict: true,
    });
    const boundedProbeCounts = (point: bigint, state: AskState) => {
      const counts: number[] = [];
      for (let level = 0; level <= 64; level += 1) {
        const size = 1n << BigInt(level);
        const nodeStart = point - point % size;
        counts.push(inspection.query(
          `SELECT membership.raised_seq, membership.ask_uid
           FROM ask_temporal_memberships AS membership
           WHERE membership.space_uid = ?
             AND membership.state = ?
             AND membership.node_level = ?
             AND membership.node_start = ?
           ORDER BY membership.raised_seq,
                    membership.ask_uid COLLATE BINARY
           LIMIT ?`,
        ).all(
          "spc_alpha",
          state,
          level,
          sequenceBytes(nodeStart),
          4,
        ).length);
      }
      return counts;
    };
    const absentAnswered = boundedProbeCounts(
      pendingBoundary,
      AskState.ANSWERED,
    );
    const historicalPendingCounts = boundedProbeCounts(
      pendingBoundary,
      AskState.PENDING,
    );
    const currentAnsweredCounts = boundedProbeCounts(
      currentBoundary,
      AskState.ANSWERED,
    );
    expect(absentAnswered).toHaveLength(65);
    expect(absentAnswered.reduce((sum, count) => sum + count, 0)).toBe(0);
    for (
      const counts of [historicalPendingCounts, currentAnsweredCounts]
    ) {
      expect(counts).toHaveLength(65);
      expect(counts.every((count) => count <= 4)).toBe(true);
      expect(counts.reduce((sum, count) => sum + count, 0))
        .toBeLessThanOrEqual(65 * 4);
    }
    const plan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT membership.raised_seq, membership.ask_uid
       FROM ask_temporal_memberships AS membership
       WHERE membership.space_uid = ?
         AND membership.state = ?
         AND membership.node_level = ?
         AND membership.node_start = ?
         AND (membership.raised_seq, membership.ask_uid) > (?, ?)
       ORDER BY membership.raised_seq,
                membership.ask_uid COLLATE BINARY
       LIMIT ?`,
    ).all(
      "spc_alpha",
      AskState.PENDING,
      0,
      sequenceBytes(pendingBoundary),
      sequenceBytes(1n),
      "ask_before",
      4,
    ) as Array<{ detail: string }>;
    const versionPlan = inspection.query(
      `EXPLAIN QUERY PLAN
       SELECT ask_uid, raised_seq, state, valid_from_seq, message
       FROM ask_versions
       WHERE space_uid = ? AND ask_uid = ? AND valid_from_seq = ?`,
    ).all(
      "spc_alpha",
      askUids[0]!,
      sequenceBytes(2n),
    ) as Array<{ detail: string }>;
    inspection.close(false);
    const details = plan.map(({ detail }) => detail).join("\n");
    expect(details).toContain(
      "PRIMARY KEY (space_uid=? AND state=? AND node_level=? AND node_start=? AND (raised_seq,ask_uid)>(?,?))",
    );
    expect(versionPlan.map(({ detail }) => detail).join("\n")).toContain(
      "PRIMARY KEY (space_uid=? AND ask_uid=? AND valid_from_seq=?)",
    );
    expect(details).not.toContain("USE TEMP B-TREE");
    repository.close();
  });

test("indexes exact Ask transition boundaries for every terminal state", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      const terminalStates = [
        AskState.ANSWERED,
        AskState.EXPIRED,
        AskState.CANCELLED,
      ] as const;
      const boundaries = new Map<AskState, {
        raised: bigint;
        resolved: bigint;
        askUid: string;
      }>();
      for (const [index, state] of terminalStates.entries()) {
        const askUid = `ask_boundary_${state}`;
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
                prompt: "Boundary?",
                allowsFreeText: true,
                createdAt: timestamp(BigInt(20 + index)),
              }),
            }),
          }),
        });
        const raised = repository.lastSequence("spc_alpha");
        const outcome = state === AskState.ANSWERED
          ? {
            case: "answer" as const,
            value: create(AskAnswerSchema, {
              text: "yes",
              answeringParticipantUid: "prt_owner",
              committedMode: AnswerCommitMode.FORK_RESUME,
            }),
          }
          : state === AskState.EXPIRED
          ? {
            case: "expiry" as const,
            value: create(AskExpirySchema, { reason: "timeout" }),
          }
          : {
            case: "cancellation" as const,
            value: create(AskCancellationSchema, { reason: "cancelled" }),
          };
        repository.append("spc_alpha", {
          participantUid: "prt_owner",
          event: ledger({
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid,
              state,
              resolution: create(AskResolutionSchema, {
                outcome,
                resolvedAt: timestamp(BigInt(30 + index)),
              }),
            }),
          }),
        });
        boundaries.set(state, {
          askUid,
          raised,
          resolved: repository.lastSequence("spc_alpha"),
        });
      }
      repository.append("spc_alpha", {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid: "ask_boundary_pending",
              spaceUid: "spc_alpha",
              askingParticipantUid: "prt_agent",
              threadUid: "thr_main",
              state: AskState.PENDING,
              prompt: "Remain?",
              allowsFreeText: true,
              createdAt: timestamp(40n),
            }),
          }),
        }),
      });

      for (const state of terminalStates) {
        const boundary = boundaries.get(state)!;
        expect(repository.listAsksAt({
          spaceUid: "spc_alpha",
          asOfSequence: boundary.raised,
          states: [AskState.PENDING],
          limit: 10,
        }).map((ask) => ask.askUid)).toContain(boundary.askUid);
        expect(repository.listAsksAt({
          spaceUid: "spc_alpha",
          asOfSequence: boundary.raised,
          states: [state],
          limit: 10,
        }).map((ask) => ask.askUid)).not.toContain(boundary.askUid);
        expect(repository.listAsksAt({
          spaceUid: "spc_alpha",
          asOfSequence: boundary.resolved,
          states: [AskState.PENDING],
          limit: 10,
        }).map((ask) => ask.askUid)).not.toContain(boundary.askUid);
        expect(repository.listAsksAt({
          spaceUid: "spc_alpha",
          asOfSequence: boundary.resolved,
          states: [state],
          limit: 10,
        }).map((ask) => ask.askUid)).toContain(boundary.askUid);
      }
      expect(repository.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: repository.lastSequence("spc_alpha"),
        states: [AskState.PENDING],
        limit: 10,
      }).map((ask) => ask.askUid)).toEqual(["ask_boundary_pending"]);
    } finally {
      repository.close();
    }
  });

test("backfills immutable Ask temporal memberships from schema v74", () => {
    const path = databasePath();
    const repository = open(path);
    createFoundation(repository);
    admitAgent(repository);
    repository.append("spc_alpha", {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid: "ask_v75_backfill",
            spaceUid: "spc_alpha",
            askingParticipantUid: "prt_agent",
            threadUid: "thr_main",
            state: AskState.PENDING,
            prompt: "Migrate?",
            allowsFreeText: true,
            createdAt: timestamp(20n),
          }),
        }),
      }),
    });
    const raised = repository.lastSequence("spc_alpha");
    repository.append("spc_alpha", {
      participantUid: "prt_owner",
      event: ledger({
        case: "askResolved",
        value: create(AskResolvedEventSchema, {
          askUid: "ask_v75_backfill",
          state: AskState.CANCELLED,
          resolution: create(AskResolutionSchema, {
            outcome: {
              case: "cancellation",
              value: create(AskCancellationSchema, { reason: "migration" }),
            },
            resolvedAt: timestamp(21n),
          }),
        }),
      }),
    });
    const resolved = repository.lastSequence("spc_alpha");
    repository.close();

    const downgrade = new Database(path, { strict: true });
    downgrade.exec(`
      DROP TRIGGER ask_temporal_memberships_update;
      DROP TRIGGER ask_temporal_memberships_delete;
      DROP TABLE ask_temporal_memberships;
      PRAGMA user_version = 74;
    `);
    downgrade.close(false);

    const migrated = open(path);
    try {
      expect(migrated.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: raised,
        states: [AskState.PENDING],
        limit: 2,
      }).map((ask) => ask.askUid)).toEqual(["ask_v75_backfill"]);
      expect(migrated.listAsksAt({
        spaceUid: "spc_alpha",
        asOfSequence: resolved,
        states: [AskState.CANCELLED],
        limit: 2,
      }).map((ask) => ask.askUid)).toEqual(["ask_v75_backfill"]);
      const inspection = new Database(path, { readonly: true, strict: true });
      expect((inspection.query("PRAGMA user_version").get() as {
        user_version: number;
    }).user_version).toBe(87);
      expect((inspection.query(
        "SELECT COUNT(*) AS count FROM ask_temporal_memberships",
      ).get() as { count: number }).count).toBeGreaterThan(0);
      inspection.close(false);
    } finally {
      migrated.close();
    }
  });
});
