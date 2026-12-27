import { describe, expect, test } from "bun:test";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AnswerAskRequestSchema,
  AskAnswerSchema,
  AskState,
  Database,
  DurableSpaceLedgerRepository,
  NOW,
  agentTurnAskRequest,
  consume,
  create,
  directories,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  prepare,
  session,
  tmpdir,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("migrates a retained v64 preparation without inventing public provenance", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-v64-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.raiseAgentTurnAsk({
        askUid: "ask_v64_prepared",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-v64-prepared"),
      });
      const prepared = repository.prepareAgentTurnAskResolution({
        askUid: "ask_v64_prepared",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "Legacy private answer",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      });
      repository.close();

      const v64 = new Database(path, { strict: true });
      expect((v64.query(
        `SELECT source_kind FROM agent_turn_ask_resolution_sources
         WHERE ask_uid = ?`,
      ).get("ask_v64_prepared") as { source_kind: number }).source_kind)
        .toBe(4);
      v64.exec(`
        DROP TRIGGER agent_turn_ask_resolution_sources_update;
        DROP TRIGGER agent_turn_ask_resolution_sources_delete;
        DROP INDEX agent_turn_ask_public_answer_source;
        DROP TABLE agent_turn_ask_resolution_sources;
        PRAGMA user_version = 64;
      `);
      v64.close(false);

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const migratedSource = new Database(path, {
        readonly: true,
        strict: true,
      });
      expect((migratedSource.query(
        `SELECT source_kind FROM agent_turn_ask_resolution_sources
         WHERE ask_uid = ?`,
      ).get("ask_v64_prepared") as { source_kind: number }).source_kind)
        .toBe(3);
      migratedSource.close(false);
      const acknowledged = repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_v64_prepared",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "worker-v64-prepared-ack",
        }),
        generation,
      );
      expect(acknowledged.response.ask?.state).toBe(AskState.ANSWERED);
      expect(() => repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          askUid: "ask_v64_prepared",
          text: "Legacy private answer",
          idempotencyKey: "fabricated-public-replay",
        }),
        {
          sessionUid: "ses_after_v64",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
      )).toThrow("Ask is already resolved");
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });
});
