import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  copyFileSync,
} from "node:fs";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  ThreadUpdatedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  FIXED_DATE,
  admitAgent,
  createFoundation,
  databasePath,
  dispatchCreated,
  foundationFor,
  ledger,
  open,
  partAdded,
  timestamp,
  turn,
  updatedThread,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("pins schema v65 Agent-Turn Ask recovery and source journals", () => {
    const pristinePath = databasePath();
    const pristineRepository = open(pristinePath);
    pristineRepository.close();
    const pristineDatabase = new Database(pristinePath, { strict: true });
    pristineDatabase.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    pristineDatabase.close(false);
    for (
      const [objectKind, objectName, expected] of [
        [
          "TRIGGER",
          "agent_turn_ask_bindings_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_bindings_delete",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "active_agent_turn_asks_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "execution_lease_interruption_retired_ask_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_prepared_resolutions_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_prepared_resolutions_delete",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_resolution_receipts_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_resolution_receipts_delete",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_session_loss_receipts_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_session_loss_receipts_delete",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_resolution_sources_update",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "TRIGGER",
          "agent_turn_ask_resolution_sources_delete",
          "Agent-Turn Ask binding trigger is invalid",
        ],
        [
          "INDEX",
          "agent_turn_ask_bindings_session",
          "Agent-Turn Ask binding index is invalid",
        ],
        [
          "INDEX",
          "active_agent_turn_asks_space_thread",
          "Agent-Turn Ask binding index is invalid",
        ],
        [
          "INDEX",
          "agent_turn_ask_prepared_delivery",
          "Agent-Turn Ask binding index is invalid",
        ],
        [
          "INDEX",
          "agent_turn_ask_public_answer_source",
          "Agent-Turn Ask binding index is invalid",
        ],
      ] as const
    ) {
      const path = databasePath();
      copyFileSync(pristinePath, path);
      const tamper = new Database(path, { strict: true });
      tamper.exec(`DROP ${objectKind} ${objectName}`);
      tamper.close(false);
      expect(() => open(path)).toThrow(expected);
    }
    // The 16 full schema reopen/tamper audits vary under load on the development machine.
  }, 10_000);

test("migrates the published v63 Ask journals into session-loss recovery", () => {
    const path = databasePath();
    const repository = open(path);
    repository.close();
    const v63 = new Database(path, { strict: true });
    v63.exec(`
      DROP TRIGGER agent_turn_ask_resolution_sources_update;
      DROP TRIGGER agent_turn_ask_resolution_sources_delete;
      DROP INDEX agent_turn_ask_public_answer_source;
      DROP TABLE agent_turn_ask_resolution_sources;
      DROP TRIGGER agent_turn_ask_session_loss_receipts_update;
      DROP TRIGGER agent_turn_ask_session_loss_receipts_delete;
      DROP TABLE agent_turn_ask_session_loss_receipts;
      DROP TRIGGER execution_lease_interruption_retired_ask_update;
      ALTER TABLE execution_lease_interruptions
        DROP COLUMN retired_agent_turn_ask_uid;
      PRAGMA user_version = 63;
    `);
    v63.close(false);

    const migrated = open(path);
    migrated.close();
    const verification = new Database(path, { readonly: true, strict: true });
    expect((verification.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version).toBe(87);
    expect((verification.query(
      `SELECT COUNT(*) AS count FROM sqlite_schema
       WHERE name = 'agent_turn_ask_session_loss_receipts'`,
    ).get() as { count: number }).count).toBe(1);
    expect((verification.query(
      `SELECT COUNT(*) AS count FROM sqlite_schema
       WHERE name = 'agent_turn_ask_resolution_sources'`,
    ).get() as { count: number }).count).toBe(1);
    expect((verification.query(
      `SELECT COUNT(*) AS count FROM pragma_table_info(
         'execution_lease_interruptions'
       ) WHERE name = 'retired_agent_turn_ask_uid'`,
    ).get() as { count: number }).count).toBe(1);
    expect((verification.query(
      `SELECT COUNT(*) AS count FROM sqlite_schema
       WHERE type = 'trigger'
         AND name = 'execution_lease_interruption_retired_ask_update'`,
    ).get() as { count: number }).count).toBe(1);
    verification.close(false);
  });

test("atomically cancels a blocked budget Ask before rejecting its targets", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.admitParticipant(
        "spc_alpha",
        create(ParticipantSchema, {
          participantUid: "prt_aaa",
          kind: ParticipantKind.HOSTED_AGENT,
          displayName: "Alpha Agent",
          agentUid: "agt_alpha",
          principalUid: "prn_alpha",
          createdAt: timestamp(2n),
        }),
      );
      const created = dispatchCreated();
      if (
        created.event.case !== "dispatchCreated" ||
        created.event.value.dispatch === undefined
      ) {
        throw new Error("expected DispatchCreated");
      }
      const createdDispatch = created.event.value.dispatch;
      createdDispatch.targets.push(create(DispatchTargetSchema, {
        participantUid: "prt_aaa",
        turnUid: "turn_alpha",
        turnStatus: TurnStatus.QUEUED,
      }));
      created.event.value.targetTurns.push(
        turn("turn_alpha", "prt_aaa", TurnStatus.QUEUED),
      );
      repository.append("spc_alpha", {
        event: created,
        participantUid: "prt_owner",
      });
      const dispatch = repository.findDispatch("dsp_one")!;
      repository.append("spc_alpha", {
        event: ledger({
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid: "ask_budget",
              spaceUid: "spc_alpha",
              askingParticipantUid: "prt_agent",
              threadUid: "thr_main",
              dispatchUid: dispatch.dispatchUid,
              state: AskState.PENDING,
              prompt: "Approve budget?",
              allowsFreeText: true,
              raisedSeq: 0n,
              createdAt: timestamp(8n),
            }),
          }),
        }),
      });
      repository.append("spc_alpha", {
        event: ledger({
          case: "dispatchStatusChanged",
          value: create(DispatchStatusChangedSchema, {
            dispatchUid: dispatch.dispatchUid,
            status: DispatchStatus.BLOCKED,
            targets: dispatch.targets,
            askUid: "ask_budget",
          }),
        }),
      });
      const before = repository.lastSequence("spc_alpha");

      const cancelled = repository.cancelBlockedDispatch(
        dispatch.dispatchUid,
        "prt_owner",
      );

      expect(cancelled.dispatch).toMatchObject({
        status: DispatchStatus.FAILED,
        targets: [
          {
            participantUid: "prt_agent",
            turnStatus: TurnStatus.REJECTED,
          },
          {
            participantUid: "prt_aaa",
            turnStatus: TurnStatus.REJECTED,
          },
        ],
      });
      expect(cancelled.dispatch.askUid).toBeUndefined();
      expect(cancelled.envelopes.map((envelope) => envelope.seq)).toEqual([
        before + 1n,
        before + 2n,
        before + 3n,
      ]);
      expect(cancelled.envelopes.map((envelope) => envelope.participantUid))
        .toEqual(["prt_owner", "prt_owner", "prt_owner"]);
      const askEvent = cancelled.envelopes[0]!.event;
      const firstTurnEvent = cancelled.envelopes[1]!.event;
      const finalTurnEvent = cancelled.envelopes[2]!.event;
      if (
        askEvent.case !== "ledger" ||
        firstTurnEvent.case !== "ledger" ||
        finalTurnEvent.case !== "ledger"
      ) {
        throw new Error("expected Space ledger events");
      }
      expect(askEvent.value.event).toMatchObject({
        case: "askResolved",
        value: {
          state: AskState.CANCELLED,
          resolution: {
            outcome: {
              case: "cancellation",
              value: { reason: "dispatch_cancelled" },
            },
          },
        },
      });
      expect(firstTurnEvent.value.event).toMatchObject({
        case: "turnRejected",
        value: {
          turnUid: "turn_alpha",
          error: { code: ErrorCode.CANCELLED },
          dispatchStatusChanged: { status: DispatchStatus.RUNNING },
        },
      });
      expect(finalTurnEvent.value.event).toMatchObject({
        case: "turnRejected",
        value: {
          turnUid: "turn_agent",
          error: { code: ErrorCode.CANCELLED },
          dispatchStatusChanged: { status: DispatchStatus.FAILED },
        },
      });
      expect(repository.snapshot("spc_alpha").asks[0]).toMatchObject({
        askUid: "ask_budget",
        state: AskState.CANCELLED,
      });
      expect(repository.findTurnView("turn_agent")?.turn).toMatchObject({
        status: TurnStatus.REJECTED,
        error: { code: ErrorCode.CANCELLED },
      });
      expect(repository.findTurnView("turn_alpha")?.turn).toMatchObject({
        status: TurnStatus.REJECTED,
        error: { code: ErrorCode.CANCELLED },
      });
    } finally {
      repository.close();
    }
  });

test("rejects immutable Thread provenance changes and cross-Space UID mutation", () => {
    const repository = open();
    try {
      createFoundation(repository);
      admitAgent(repository);
      repository.append("spc_alpha", {
        event: dispatchCreated(),
        participantUid: "prt_owner",
      });
      const provenanceChange = updatedThread("forged");
      provenanceChange.createdAt = timestamp(99n);
      expect(() => repository.append("spc_alpha", {
        event: ledger({
          case: "threadUpdated",
          value: create(ThreadUpdatedSchema, { thread: provenanceChange }),
        }),
      })).toThrow("immutable Thread provenance");

      const second = foundationFor("spc_beta", "thr_beta", "Beta");
      repository.createSpace({
        ...second,
        defaultThread: second.thread,
        emittedAt: FIXED_DATE,
      });
      expect(() => repository.append("spc_beta", { event: partAdded() })).toThrow(
        "another Space",
      );
      expect(repository.lastSequence("spc_alpha")).toBe(2n);
      expect(repository.lastSequence("spc_beta")).toBe(1n);
    } finally {
      repository.close();
    }
  });
});
