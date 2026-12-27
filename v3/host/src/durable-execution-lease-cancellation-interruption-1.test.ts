import { describe, expect, test } from "bun:test";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  ContentPartSchema,
  Database,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseState,
  HarnessFailureDetailSchema,
  NOW,
  ReportAgentTurnProgressRequestSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnStatus,
  clone,
  completion,
  consume,
  create,
  directories,
  fromBinary,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  revoke,
  session,
  tmpdir,
  toBinary,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("records revoke-first interruption truth and excludes later execution effects", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const sequenceBefore = repository.lastSequence("spc_alpha");

      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        7n,
        ts(5n),
        NOW,
        { requestingParticipantUid: "prt_owner" },
      );
      expect(interrupted).toMatchObject({
        replayed: false,
        completionWon: false,
        revocation: { state: ExecutionLeaseState.REVOKED },
        interruption: {
          state: ExecutionLeaseState.REVOKED,
          reasonRef: "turn_cancelled",
          workerGeneration: 7n,
        },
      });
      expect(interrupted.interruptionSha256).toHaveLength(32);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === "turn_agent"
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.findAgentSession("ags_one")?.state).toBe(AgentSessionState.RUNNING);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore);
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid)).toMatchObject({
        request: revoke(),
        interruption: interrupted.interruption,
        interruptionSha256: interrupted.interruptionSha256!,
        requestingParticipantUid: "prt_owner",
      });

      const replay = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        7n,
        ts(5n),
        NOW,
        { requestingParticipantUid: "prt_owner" },
      );
      expect(replay.replayed).toBe(true);
      expect(replay.interruptionSha256).toEqual(interrupted.interruptionSha256);
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke("dispatch_cancelled"),
        ExecutionLeaseState.REVOKED,
        7n,
        ts(5n),
      )).toThrow("replay conflicts");
      expect(() => repository.completeExecutionLease(completion())).toThrow("not CONSUMED");
      expect(() => repository.reportAgentTurnProgress(create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        progressSeq: 1n,
        progress: create(AgentTurnProgressSchema, {
          progress: { case: "heartbeat", value: create(AgentTurnHeartbeatSchema) },
        }),
      }))).toThrow("not CONSUMED");
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore);

      const wrongAcknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        interruptionSha256: new Uint8Array(32).fill(9),
        idempotencyKey: "interrupt-ack-one",
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
      });
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        wrongAcknowledgement,
        7n,
      )).toThrow("digest mismatch");
      const acknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        ...wrongAcknowledgement,
        interruptionSha256: interrupted.interruptionSha256!,
      });
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        8n,
      )).toThrow("generation mismatch");
      const finalized = repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        7n,
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        turn: { status: TurnStatus.CANCELLED, parts: [] },
        agentSession: { state: AgentSessionState.READY, lastError: undefined },
        committedSpaceLedgerSeq: sequenceBefore + 1n,
      });
      expect(finalized.turn?.usage).toBeUndefined();
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.acknowledgeAgentTurnExecutionLeaseInterruption(acknowledgement, 7n))
        .toEqual(finalized);
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        8n,
      )).toThrow("generation mismatch");
      const terminalReplay = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        7n,
        ts(5n),
        NOW,
        { requestingParticipantUid: "prt_owner" },
      );
      expect(terminalReplay).toMatchObject({
        replayed: true,
        completionWon: false,
        deliveryRequired: false,
      });
      expect(terminalReplay.interruption).toBeUndefined();
      expect(repository.replay("spc_alpha").at(-1)?.participantUid).toBe("prt_owner");
      const conflictingAcknowledgement = clone(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        acknowledgement,
      );
      conflictingAcknowledgement.idempotencyKey = "interrupt-ack-other";
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        conflictingAcknowledgement,
        7n,
      )).toThrow("replay conflicts");
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
    } finally {
      repository.close();
    }
  });

test("disconnects an unready STARTING session and rejects a non-pristine queued Turn", () => {
    const repository = open();
    try {
      prepare(repository);
      const starting = session();
      starting.state = AgentSessionState.STARTING;
      repository.issueAgentTurnExecutionLease(lease(), starting, materializedContext());
      repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
      );
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.DISCONNECTED,
        lastError: { code: ErrorCode.CANCELLED, retryable: true },
      });
    } finally {
      repository.close();
    }

    const corrupt = open();
    try {
      prepare(corrupt);
      corrupt.issueAgentTurnExecutionLease(lease(), session(), materializedContext());
      corrupt.append("spc_alpha", {
        participantUid: "prt_agent",
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "partAdded",
            value: create(TurnPartAddedSchema, {
              turnUid: "turn_agent",
              partIndex: 0,
              part: create(ContentPartSchema, {
                part: { case: "text", value: create(TextPartSchema, { text: "invalid" }) },
              }),
            }),
          },
        }),
      });
      expect(() => corrupt.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
      )).toThrow("pre-consume Turn binding");
      expect(corrupt.findExecutionLease("exl_one")?.state).toBe(ExecutionLeaseState.ISSUED);
    } finally {
      corrupt.close();
    }
  });

test("replays an issued revocation after restart without scheduling Worker recovery", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-issued-revoke-replay-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    const first = repository.beginAgentTurnExecutionLeaseInterruption(
      revoke(),
      ExecutionLeaseState.REVOKED,
      undefined,
      undefined,
      NOW,
      { requestingParticipantUid: "prt_owner" },
    );
    expect(first.requestingParticipantUid).toBe("prt_owner");
    expect(repository.replay("spc_alpha").at(-1)?.participantUid).toBe("prt_owner");
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(repository.listPendingExecutionLeaseInterruptions()).toEqual([]);
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid))
        .toBeUndefined();
      expect(repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        undefined,
        undefined,
        NOW,
        { requestingParticipantUid: "prt_owner" },
      )).toEqual({ ...first, replayed: true });
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        undefined,
        undefined,
        NOW,
        { requestingParticipantUid: "prt_agent" },
      )).toThrow("replay conflicts");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

test("completion wins the durable race and invalid reason/state pairs are write-free", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke("lease_expired"),
        ExecutionLeaseState.REVOKED,
        1n,
        ts(5n),
      )).toThrow("reason/state mismatch");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);

      repository.completeExecutionLease(completion());
      const sequenceAfterCompletion = repository.lastSequence("spc_alpha");
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke("lease_expired"),
        ExecutionLeaseState.ISSUED as ExecutionLeaseState.REVOKED,
        1n,
        ts(5n),
      )).toThrow("interruption state is invalid");
      const result = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        1n,
        ts(10n),
      );
      expect(result).toMatchObject({
        replayed: true,
        completionWon: true,
        revocation: { state: ExecutionLeaseState.COMPLETED },
      });
      expect(result.interruption).toBeUndefined();
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid)).toBeUndefined();
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceAfterCompletion);
    } finally {
      repository.close();
    }
  });

test("cleanup disposition preserves confirmed provider readiness and disconnects unknown state", () => {
    for (const [disposition, expectedState] of [
      [
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
        AgentSessionState.READY,
      ],
      [
        ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
        AgentSessionState.DISCONNECTED,
      ],
    ] as const) {
      const repository = open();
      try {
        prepare(repository);
        const token = lease();
        repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
        repository.consumeExecutionLease(consume(token));
        repository.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          providerSessionRef: "foreign-thread-interrupted",
          idempotencyKey: "bind-interrupted",
          providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
        }));
        const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
          revoke(),
          ExecutionLeaseState.REVOKED,
          9n,
          ts(5n),
        );
        const acknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          interruptionSha256: interrupted.interruptionSha256!,
          idempotencyKey: `interrupt-disposition-${disposition}`,
          cleanupDisposition: disposition,
        });
        const finalized = repository.acknowledgeAgentTurnExecutionLeaseInterruption(
          acknowledgement,
          9n,
        );
        expect(finalized.agentSession).toMatchObject({
          state: expectedState,
          providerSessionRef: "foreign-thread-interrupted",
        });
        if (expectedState === AgentSessionState.READY) {
          expect(finalized.agentSession?.lastError).toBeUndefined();
        } else {
          expect(finalized.agentSession?.lastError).toMatchObject({
            code: ErrorCode.CANCELLED,
            retryable: true,
          });
        }
      } finally {
        repository.close();
      }
    }
  });

test("replays exact interruption after restart and after its force deadline", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-replay-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    const first = repository.beginAgentTurnExecutionLeaseInterruption(
      revoke(),
      ExecutionLeaseState.REVOKED,
      11n,
      ts(5n),
      NOW,
      { requestingParticipantUid: "prt_owner" },
    );
    repository.close();

    repository = new DurableSpaceLedgerRepository(
      path,
      () => new Date(NOW.getTime() + 10_000),
    );
    try {
      const replay = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        11n,
        ts(5n),
        NOW,
        { requestingParticipantUid: "prt_owner" },
      );
      expect(replay).toMatchObject({ replayed: true, deliveryRequired: true });
      expect(replay.requestingParticipantUid).toBe("prt_owner");
      expect(replay.interruptionSha256).toEqual(first.interruptionSha256);
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid))
        .toMatchObject({ requestingParticipantUid: "prt_owner" });
      const finalized = repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        11n,
        replay.interruptionSha256!,
        new Date(NOW.getTime() + 10_000),
      );
      expect(finalized.turn?.status).toBe(TurnStatus.CANCELLED);
      expect(finalized.turn?.error).toMatchObject({
        code: ErrorCode.CANCELLED,
        retryable: false,
      });
      const detailAny = finalized.turn?.error?.details[0];
      expect(fromBinary(HarnessFailureDetailSchema, detailAny!.value)).toMatchObject({
        failureReasonRef: "execution_cancelled",
        harnessRef: "harness.test",
        agentSessionUid: "ags_one",
        executionPhaseRef: "turn",
        interruptionReasonRef: "turn_cancelled",
      });
      expect(repository.replay("spc_alpha").at(-1)?.participantUid).toBe("prt_owner");
      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === token.turnUid
      )?.error).toEqual(finalized.turn?.error);
    } finally {
      repository.close();
    }
  });

test("rejects a first Worker cleanup acknowledgement at or after force_at", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        15n,
        ts(5n),
      );
      const acknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        interruptionSha256: interrupted.interruptionSha256!,
        idempotencyKey: "interrupt-late-worker-ack",
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
      });
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        15n,
        new Date(NOW.getTime() + 5_000),
      )).toThrow("missed its cleanup deadline");
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === token.turnUid
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

test("trusted forced cleanup requires exact native proof at or after force_at", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerSessionRef: "foreign-thread-forced",
        idempotencyKey: "bind-forced",
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      }));
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        16n,
        ts(5n),
      );
      const digest = interrupted.interruptionSha256!;
      const selfAsserted = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        interruptionSha256: digest,
        idempotencyKey: "worker-cannot-force",
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition.FORCED_PROCESS_GROUP_TERMINATION,
      });
      expect(() => repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        selfAsserted,
        16n,
      )).toThrow("Worker interruption acknowledgement cleanup disposition is invalid");
      expect(() => repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        16n,
        digest,
        new Date(NOW.getTime() + 4_999),
      )).toThrow("preceded its durable deadline");
      expect(() => repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        17n,
        digest,
        new Date(NOW.getTime() + 5_000),
      )).toThrow("generation mismatch");
      expect(() => repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        16n,
        new Uint8Array(32).fill(9),
        new Date(NOW.getTime() + 5_000),
      )).toThrow("digest mismatch");

      const finalized = repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        16n,
        digest,
        new Date(NOW.getTime() + 5_000),
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        turn: { status: TurnStatus.CANCELLED },
        agentSession: {
          state: AgentSessionState.DISCONNECTED,
          providerSessionRef: "foreign-thread-forced",
        },
      });
      expect(repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        16n,
        digest,
        new Date(NOW.getTime() + 6_000),
      )).toEqual(finalized);
      expect(repository.replay("spc_alpha").at(-1)?.participantUid).toBe("prt_agent");
    } finally {
      repository.close();
    }
  });

test("a late trusted force observation replays an already committed graceful winner", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        18n,
        ts(5n),
      );
      const acknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        interruptionSha256: interrupted.interruptionSha256!,
        idempotencyKey: "graceful-wins-force-race",
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
      });
      const graceful = repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        18n,
      );
      expect(repository.finalizeAgentTurnExecutionLeaseForcedCleanup(
        token.executionLeaseUid,
        18n,
        interrupted.interruptionSha256!,
        new Date(NOW.getTime() + 5_000),
      )).toEqual(graceful);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });

test("replays a finalized acknowledgement independently of later session evolution", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-finalized-replay-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
      revoke(),
      ExecutionLeaseState.REVOKED,
      13n,
      ts(5n),
    );
    const acknowledgement = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
      executionLeaseUid: token.executionLeaseUid,
      interruptionSha256: interrupted.interruptionSha256!,
      idempotencyKey: "interrupt-finalized-replay",
      cleanupDisposition:
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
    });
    const finalized = repository.acknowledgeAgentTurnExecutionLeaseInterruption(
      acknowledgement,
      13n,
    );
    const sequenceAfterFinalization = repository.lastSequence("spc_alpha");
    repository.close();

    const database = new Database(path, { strict: true });
    const row = database.query(
      "SELECT message FROM agent_sessions WHERE agent_session_uid = ?",
    ).get("ags_one") as { message: Uint8Array };
    const evolved = fromBinary(AgentSessionSchema, row.message);
    evolved.updatedAt = ts(30n);
    database.query(
      "UPDATE agent_sessions SET message = ? WHERE agent_session_uid = ?",
    ).run(toBinary(AgentSessionSchema, evolved), "ags_one");
    database.close(false);

    repository = new DurableSpaceLedgerRepository(
      path,
      () => new Date(NOW.getTime() + 10_000),
    );
    try {
      expect(repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        13n,
      )).toEqual(finalized);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceAfterFinalization);
    } finally {
      repository.close();
    }
  });

test("fails closed when terminal interruption truth loses its finalization row", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-missing-finalization-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
      revoke(),
      ExecutionLeaseState.REVOKED,
      14n,
      ts(5n),
    );
    repository.acknowledgeAgentTurnExecutionLeaseInterruption(
      create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        interruptionSha256: interrupted.interruptionSha256!,
        idempotencyKey: "interrupt-missing-finalization",
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
      }),
      14n,
    );
    const sequenceAfterFinalization = repository.lastSequence("spc_alpha");
    repository.close();

    const database = new Database(path, { strict: true });
    database.query(
      "DELETE FROM execution_lease_interruption_finalizations WHERE execution_lease_uid = ?",
    ).run(token.executionLeaseUid);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        14n,
        ts(5n),
      )).toThrow("unfinished interruption lost its current running execution");
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceAfterFinalization);
    } finally {
      repository.close();
    }
  });
});
