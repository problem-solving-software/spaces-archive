import { describe, expect, test } from "bun:test";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AgentSessionState,
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  AnswerCommitMode,
  AskAnswerSchema,
  AskKind,
  AskState,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  NOW,
  agentTurnAskRequest,
  canonicalProtoBytes,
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
  transportTestUid,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("persists the exact ordered authorizing Grant projection", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-grants-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      const firstGrantUid = transportTestUid("grt", 1_101);
      const secondGrantUid = transportTestUid("grt", 1_102);
      token.authorizingGrantUids = [firstGrantUid, secondGrantUid];
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          `SELECT ordinal, grant_uid
           FROM execution_lease_authorizing_grants
           WHERE execution_lease_uid = ?
           ORDER BY ordinal`,
        ).all(token.executionLeaseUid)).toEqual([
          { ordinal: 0, grant_uid: firstGrantUid },
          { ordinal: 1, grant_uid: secondGrantUid },
        ]);
      } finally {
        database.close(false);
      }

      const malformed = lease();
      malformed.executionLeaseUid = "exl_duplicate_grants";
      const duplicateGrantUid = transportTestUid("grt", 1_103);
      malformed.authorizingGrantUids = [
        duplicateGrantUid,
        duplicateGrantUid,
      ];
      expect(() => repository.issueAgentTurnExecutionLease(
        malformed,
        session(),
        materializedContext(),
      )).toThrow("authorizing Grant uids must be unique");
    } finally {
      repository.close();
    }
  });

test("backfills v68 lease Grant dependencies and rejects later tampering", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-grants-v69-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    const migratedGrantUid = transportTestUid("grt", 1_104);
    token.authorizingGrantUids = [migratedGrantUid];
    repository.issueAgentTurnExecutionLease(
      token,
      session(),
      materializedContext(),
    );
    repository.close();

    let database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER execution_lease_authorizing_grants_update;
      DROP TRIGGER execution_lease_authorizing_grants_delete;
      DROP INDEX execution_lease_authorizing_grants_lookup;
      DROP TABLE execution_lease_authorizing_grants;
      PRAGMA user_version = 68;
    `);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    repository.close();
    database = new Database(path, { strict: true });
    expect(database.query(
      `SELECT ordinal, grant_uid
       FROM execution_lease_authorizing_grants
       WHERE execution_lease_uid = ?`,
    ).all(token.executionLeaseUid)).toEqual([
      { ordinal: 0, grant_uid: migratedGrantUid },
    ]);
    database.exec(`
      DROP TRIGGER execution_lease_authorizing_grants_delete;
      DELETE FROM execution_lease_authorizing_grants
      WHERE execution_lease_uid = 'exl_one';
    `);
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
      .toThrow("projection schema is invalid");
  });

test("atomically binds one live Worker Ask and replays its exact request", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-"));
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
      const beforeHead = repository.lastSequence("spc_alpha");
      const beforeAttention = repository.attentionSequence();
      const request = agentTurnAskRequest();
      const raised = repository.raiseAgentTurnAsk({
        askUid: "ask_agent_one",
        workerGeneration: generation,
        request,
      });
      expect(raised.replayed).toBe(false);
      expect(raised.runtimeBindingSha256).toHaveLength(32);
      expect(raised.ask).toMatchObject({
        askUid: "ask_agent_one",
        spaceUid: "spc_alpha",
        threadUid: "thr_main",
        turnUid: "turn_agent",
        dispatchUid: "dsp_one",
        askingParticipantUid: "prt_agent",
        kind: AskKind.QUESTION,
        state: AskState.PENDING,
        prompt: "Choose a path",
        allowsFreeText: true,
        commitMode: AnswerCommitMode.IN_PLACE,
        raisedSeq: beforeHead + 1n,
      });
      expect(raised.raisedEnvelope.seq).toBe(beforeHead + 1n);
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead + 1n);
      expect(repository.attentionSequence()).toBe(beforeAttention + 1n);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.WAITING_ASK);
      expect(repository.findExecutionLease("exl_one")?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(repository.snapshot("spc_alpha").asks).toHaveLength(1);

      const replay = repository.raiseAgentTurnAsk({
        askUid: "ask_unused_replay",
        workerGeneration: generation,
        request,
      });
      expect(replay.replayed).toBe(true);
      expect(replay.ask).toEqual(raised.ask);
      expect(replay.runtimeBindingSha256)
        .toEqual(raised.runtimeBindingSha256);
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead + 1n);
      expect(repository.attentionSequence()).toBe(beforeAttention + 1n);
      expect(() => repository.raiseAgentTurnAsk({
        askUid: "ask_changed",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-one", "Changed"),
      })).toThrow("idempotency key conflicts");
      expect(() => repository.raiseAgentTurnAsk({
        askUid: "ask_wrong_generation",
        workerGeneration: generation + 1n,
        request,
      })).toThrow("idempotency key conflicts");
      expect(() => repository.raiseAgentTurnAsk({
        askUid: "ask_second",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-two"),
      })).toThrow("exact live execution");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const restartedReplay = repository.raiseAgentTurnAsk({
        askUid: "ask_unused_after_restart",
        workerGeneration: generation,
        request,
      });
      expect(restartedReplay.replayed).toBe(true);
      expect(restartedReplay.ask).toEqual(raised.ask);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("keeps preparation inert and terminalizes only on exact Worker acknowledgement", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-ack-"));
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
        askUid: "ask_agent_ack",
        workerGeneration: generation,
        request: agentTurnAskRequest(),
      });
      const beforePreparedHead = repository.lastSequence("spc_alpha");
      const beforePreparedAttention = repository.attentionSequence();
      const candidate = {
        askUid: "ask_agent_ack",
        state: AskState.ANSWERED as const,
        outcome: {
          case: "answer" as const,
          value: create(AskAnswerSchema, {
            text: "Take the careful path",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      };
      const prepared = repository.prepareAgentTurnAskResolution(
        candidate,
        new Date(NOW.getTime() + 1_000),
      );
      expect(prepared.replayed).toBe(false);
      expect(prepared.response.preparedResolution).toMatchObject({
        askUid: "ask_agent_ack",
        executionLeaseUid: "exl_one",
        workerGeneration: generation,
        state: AskState.ANSWERED,
        committedMode: AnswerCommitMode.IN_PLACE,
      });
      expect(prepared.response.preparedResolution?.deliverySha256)
        .toHaveLength(32);
      expect(repository.lastSequence("spc_alpha")).toBe(beforePreparedHead);
      expect(repository.attentionSequence()).toBe(beforePreparedAttention);
      expect(repository.snapshot("spc_alpha").asks[0]?.state)
        .toBe(AskState.PENDING);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.WAITING_ASK);

      const preparedReplay = repository.prepareAgentTurnAskResolution(
        candidate,
        new Date(NOW.getTime() + 9_000),
      );
      expect(preparedReplay.replayed).toBe(true);
      expect(preparedReplay.response).toEqual(prepared.response);
      expect(() => repository.prepareAgentTurnAskResolution({
        ...candidate,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "A conflicting answer",
            answeringParticipantUid: "prt_owner",
          }),
        },
      })).toThrow("resolution candidate conflicts");

      const acknowledgement = create(
        AcknowledgeAgentTurnAskResolutionRequestSchema,
        {
          askUid: "ask_agent_ack",
          executionLeaseUid: "exl_one",
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "worker-ask-ack-one",
        },
      );
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          ...acknowledgement,
          deliverySha256: new Uint8Array(32).fill(9),
        }),
        generation,
      )).toThrow("does not match its live binding");
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        acknowledgement,
        generation + 1n,
      )).toThrow("does not match its live binding");
      expect(repository.snapshot("spc_alpha").asks[0]?.state)
        .toBe(AskState.PENDING);
      const acknowledged = repository.acknowledgeAgentTurnAskResolution(
        acknowledgement,
        generation,
        new Date(NOW.getTime() + 2_000),
      );
      expect(acknowledged.replayed).toBe(false);
      expect(acknowledged.response.ask).toMatchObject({
        askUid: "ask_agent_ack",
        state: AskState.ANSWERED,
      });
      expect(
        acknowledged.response.ask?.resolution?.outcome.case,
      ).toBe("answer");
      expect(acknowledged.response.agentSession?.state)
        .toBe(AgentSessionState.RUNNING);
      expect(repository.lastSequence("spc_alpha"))
        .toBe(beforePreparedHead + 1n);
      expect(repository.attentionSequence())
        .toBe(beforePreparedAttention + 1n);

      const exactReplay = repository.acknowledgeAgentTurnAskResolution(
        acknowledgement,
        generation,
        new Date(NOW.getTime() + 8_000),
      );
      expect(exactReplay.replayed).toBe(true);
      expect(exactReplay.response).toEqual(acknowledged.response);
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          ...acknowledgement,
          idempotencyKey: "changed-ack-key",
        }),
        generation,
      )).toThrow("acknowledgement replay conflicts");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const restartReplay = repository.acknowledgeAgentTurnAskResolution(
        acknowledgement,
        generation,
      );
      expect(restartReplay.replayed).toBe(true);
      expect(restartReplay.response).toEqual(acknowledged.response);
      expect(repository.integrityCheck()).toBe("ok");

      repository.close();
      const tamper = new Database(path, { strict: true });
      const deleteTrigger = tamper.query(
        `SELECT sql FROM sqlite_master
         WHERE type = 'trigger'
           AND name = 'agent_turn_ask_resolution_receipts_delete'`,
      ).get() as { sql: string };
      tamper.exec("DROP TRIGGER agent_turn_ask_resolution_receipts_delete");
      tamper.query(
        `DELETE FROM agent_turn_ask_resolution_receipts WHERE ask_uid = ?`,
      ).run("ask_agent_ack");
      tamper.exec(deleteTrigger.sql);
      tamper.close(false);
      expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
        .toThrow(
          "unacknowledged Agent-Turn Ask preparation has an invalid terminal winner",
        );
    } finally {
      repository.close();
    }
  });

test("journals one public answer source through acknowledgement and restart replay", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-source-"));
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
        askUid: "ask_public_source",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-public-source"),
      });
      const request = create(AnswerAskRequestSchema, {
        askUid: "ask_public_source",
        text: "Take the careful path",
        idempotencyKey: "public-answer-one",
      });
      const actor = {
        sessionUid: "ses_public_one",
        principalUid: "pri_00000000000070008000000000000001",
        participantUid: "prt_owner",
        clientUid: "cli_public_one",
      };
      const beforeHead = repository.lastSequence("spc_alpha");
      const beforeAttention = repository.attentionSequence();
      const claimed = repository.prepareAgentTurnAskAnswer(
        request,
        actor,
        new Date(NOW.getTime() + 1_000),
      );
      expect(claimed.case).toBe("owned");
      if (claimed.case === "completed") throw new Error("unexpected completion");
      expect(claimed.prepared).toMatchObject({
        replayed: false,
        sourceDisposition: "owned",
      });
      expect(repository.snapshot("spc_alpha").asks[0]?.state)
        .toBe(AskState.PENDING);
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead);
      expect(repository.attentionSequence()).toBe(beforeAttention);

      const joined = repository.prepareAgentTurnAskAnswer(
        request,
        { ...actor, sessionUid: "ses_public_replay", clientUid: "cli_other" },
        new Date(NOW.getTime() + 1_500),
      );
      expect(joined.case).toBe("owned");
      if (joined.case === "completed") throw new Error("unexpected completion");
      expect(joined.prepared.response).toEqual(claimed.prepared.response);
      expect(joined.prepared.replayed).toBe(true);
      expect(() => repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          ...request,
          text: "Changed under the winning key",
        }),
        actor,
      )).toThrow(
        "AnswerAsk idempotency key conflicts with a different request",
      );

      expect(() => repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          askUid: "ask_public_source",
          idempotencyKey: "invalid-empty-contender",
        }),
        actor,
      )).toThrow("Ask answer requires an option or free text");
      expect(() => repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          ...request,
          idempotencyKey: "invalid-actor-contender",
        }),
        { ...actor, principalUid: "pri_00000000000070008000000000000007" },
      )).toThrow("Agent-Turn Ask public answer source is invalid");

      const loser = repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          ...request,
          text: "Take a different path",
          idempotencyKey: "public-answer-two",
        }),
        actor,
        new Date(NOW.getTime() + 1_750),
      );
      expect(loser.case).toBe("competing");
      if (loser.case === "completed") throw new Error("unexpected completion");
      expect(loser.prepared.response).toEqual(claimed.prepared.response);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const pendingRestartReplay = repository.prepareAgentTurnAskAnswer(
        request,
        { ...actor, sessionUid: "ses_pending_restart" },
      );
      expect(pendingRestartReplay.case).toBe("owned");
      if (pendingRestartReplay.case === "completed") {
        throw new Error("unexpected completion");
      }
      expect(pendingRestartReplay.prepared.response)
        .toEqual(claimed.prepared.response);
      expect(repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          ...request,
          idempotencyKey: "pending-restart-contender",
        }),
        actor,
      )).toMatchObject({
        case: "competing",
        prepared: { response: claimed.prepared.response },
      });

      const delivery =
        claimed.prepared.response.preparedResolution!.deliverySha256;
      const acknowledged = repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_public_source",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256: delivery,
          idempotencyKey: "worker-public-source-ack",
        }),
        generation,
        new Date(NOW.getTime() + 2_000),
      );
      expect(acknowledged.response.ask).toMatchObject({
        state: AskState.ANSWERED,
        resolution: {
          outcome: {
            case: "answer",
            value: {
              text: "Take the careful path",
              answeringParticipantUid: "prt_owner",
              answeringClientUid: "cli_public_one",
              committedMode: AnswerCommitMode.IN_PLACE,
            },
          },
        },
      });
      const replay = repository.prepareAgentTurnAskAnswer(
        request,
        { ...actor, sessionUid: "ses_after_ack", clientUid: "cli_after_ack" },
      );
      expect(replay).toMatchObject({
        case: "completed",
        replayed: true,
        response: { ask: { state: AskState.ANSWERED } },
      });
      expect(() => repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          ...request,
          idempotencyKey: "public-answer-loser-after-ack",
        }),
        actor,
      )).toThrow("Ask is already resolved");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const restartReplay = repository.prepareAgentTurnAskAnswer(
        request,
        actor,
      );
      expect(restartReplay).toEqual(replay);
      expect(repository.integrityCheck()).toBe("ok");

      repository.close();
      const extraResult = new Database(path, { strict: true });
      const fabricatedRequest = create(AnswerAskRequestSchema, {
        askUid: "ask_public_source",
        text: "Fabricated loser",
        idempotencyKey: "fabricated-loser-success",
      });
      extraResult.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request,
           result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        "pri_00000000000070008000000000000001",
        AnswerAskRequestSchema.typeName,
        fabricatedRequest.idempotencyKey,
        canonicalProtoBytes(AnswerAskRequestSchema, fabricatedRequest),
        AnswerAskResponseSchema.typeName,
        canonicalProtoBytes(
          AnswerAskResponseSchema,
          (replay.case === "completed"
            ? replay.response
            : (() => {
              throw new Error("unexpected pending replay");
            })()),
        ),
      );
      extraResult.close(false);
      expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
        .toThrow("Agent-Turn AnswerAsk public result has no exact source");

      const tamper = new Database(path, { strict: true });
      tamper.query(
        `DELETE FROM idempotency_results
         WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`,
      ).run(
        "pri_00000000000070008000000000000001",
        AnswerAskRequestSchema.typeName,
        fabricatedRequest.idempotencyKey,
      );
      const updateTrigger = tamper.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'agent_turn_ask_resolution_sources_update'`,
      ).get() as { sql: string };
      tamper.exec("DROP TRIGGER agent_turn_ask_resolution_sources_update");
      tamper.query(
        `UPDATE agent_turn_ask_resolution_sources
         SET source_sha256 = zeroblob(32) WHERE ask_uid = ?`,
      ).run("ask_public_source");
      tamper.exec(updateTrigger.sql);
      tamper.close(false);
      expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
        .toThrow("stored Agent-Turn Ask resolution source is inconsistent");
    } finally {
      repository.close();
    }
  });
});
