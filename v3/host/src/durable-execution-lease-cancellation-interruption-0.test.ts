import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnExecutionLeaseRaceError,
  Database,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  NOW,
  TimestampSchema,
  TurnStatus,
  clone,
  consume,
  directories,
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
import {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  INSTALLED_CODEX_SEAL,
} from "./durable-execution-lease-cancellation-interruption-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("persists the admitted Codex seal atomically with its exact generation", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      const codex = session(AgentProviderSessionPersistence.PERSISTENT);
      codex.harnessRef = "openai.codex-app-server";
      codex.providerRef = "openai";
      codex.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
      repository.issueAgentTurnExecutionLease(token, codex, materializedContext());

      expect(() => repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      )).toThrow("persistent Codex Worker generation requires an admitted seal");

      const sealBytes = encodeInstalledCodexSeal(INSTALLED_CODEX_SEAL);
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
        NOW,
        sealBytes,
      )).toBe(1n);
      expect(repository.findExecutionLeaseWorkerGenerationSeal(
        token.executionLeaseUid,
      )).toEqual({
        workerGeneration: 1n,
        seal: sealBytes,
        sealSha256: installedCodexSealSha256(sealBytes),
      });

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.findExecutionLeaseWorkerGenerationSeal(
        token.executionLeaseUid,
      )).toEqual({
        workerGeneration: 1n,
        seal: sealBytes,
        sealSha256: installedCodexSealSha256(sealBytes),
      });
    } finally {
      repository.close();
    }
  });

test("ordinary generations reject Codex seal authority and remain nullable", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const sealBytes = encodeInstalledCodexSeal(INSTALLED_CODEX_SEAL);

      expect(() => repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
        NOW,
        sealBytes,
      )).toThrow("ordinary Worker generation cannot carry an installed provider seal");
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid))
        .toBeUndefined();
      expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid))
        .toBe(1n);
      expect(repository.findExecutionLeaseWorkerGenerationSeal(
        token.executionLeaseUid,
      )).toEqual({
        workerGeneration: 1n,
      });
    } finally {
      repository.close();
    }
  });

test("migrates v79 generations as legacy seal-unavailable rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-v79-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    new DurableSpaceLedgerRepository(path, () => NOW).close();
    const legacy = new Database(path, { strict: true });
    legacy.exec(`
      DROP TRIGGER execution_lease_worker_generation_codex_seal_immutable;
      DROP TABLE execution_lease_worker_generations;
      CREATE TABLE execution_lease_worker_generations (
        execution_lease_uid TEXT NOT NULL
          REFERENCES execution_leases(execution_lease_uid),
        worker_generation BLOB PRIMARY KEY NOT NULL
          CHECK(length(worker_generation) = 8 AND worker_generation != zeroblob(8)),
        allocated_at BLOB NOT NULL CHECK(length(allocated_at) > 0)
      ) STRICT;
      CREATE INDEX execution_lease_worker_generations_lease
        ON execution_lease_worker_generations(execution_lease_uid, worker_generation);
      CREATE UNIQUE INDEX execution_lease_worker_generation_identity_v32
        ON execution_lease_worker_generations(
          execution_lease_uid, worker_generation
        );
      PRAGMA user_version = 79;
    `);
    legacy.close(false);

    const migrated = new DurableSpaceLedgerRepository(path, () => NOW);
    migrated.close();
    const inspection = new Database(path, { readonly: true, strict: true });
    try {
      expect((inspection.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version).toBe(87);
      const columns = inspection.query(
        "PRAGMA table_info(execution_lease_worker_generations)",
      ).all() as Array<{ name: string }>;
      expect(columns.map(({ name }) => name)).toContain("installed_codex_seal");
      expect(columns.map(({ name }) => name)).toContain(
        "installed_codex_seal_sha256",
      );
    } finally {
      inspection.close(false);
    }
  });

test("rejects a malformed seal without consuming a generation", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      const codex = session(AgentProviderSessionPersistence.PERSISTENT);
      codex.harnessRef = "openai.codex-app-server";
      codex.providerRef = "openai";
      codex.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
      repository.issueAgentTurnExecutionLease(token, codex, materializedContext());

      expect(() => repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
        NOW,
        new Uint8Array(59),
      )).toThrow("persistent Codex Worker generation seal is invalid");
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid))
        .toBeUndefined();
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
        NOW,
        encodeInstalledCodexSeal(INSTALLED_CODEX_SEAL),
      )).toBe(1n);
    } finally {
      repository.close();
    }
  });

test("schema rejects partial durable Codex seal rows", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-partial-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.close();

    const database = new Database(path, { strict: true });
    try {
      expect(() => database.query(
        `INSERT INTO execution_lease_worker_generations(
           execution_lease_uid, worker_generation, allocated_at,
           installed_codex_seal, installed_codex_seal_sha256
         ) VALUES (?, ?, ?, NULL, ?)`,
      ).run(
        token.executionLeaseUid,
        Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1),
        toBinary(TimestampSchema, ts()),
        new Uint8Array(32),
      )).toThrow("installed_codex_seal");
    } finally {
      database.close(false);
    }
  });

test("durable Codex seals are immutable and digest-verified after restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-tamper-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    const codex = session(AgentProviderSessionPersistence.PERSISTENT);
    codex.harnessRef = "openai.codex-app-server";
    codex.providerRef = "openai";
    codex.providerStateRef = CODEX_PERSISTENT_PROVIDER_STATE_REF;
    repository.issueAgentTurnExecutionLease(token, codex, materializedContext());
    repository.allocateExecutionLeaseWorkerGeneration(
      token.executionLeaseUid,
      NOW,
      encodeInstalledCodexSeal(INSTALLED_CODEX_SEAL),
    );
    repository.close();

    const database = new Database(path, { strict: true });
    expect(() => database.query(
      `DELETE FROM execution_lease_worker_generations
       WHERE execution_lease_uid = ?`,
    ).run(token.executionLeaseUid)).toThrow(
      "Worker generation Codex seal is immutable",
    );
    expect(() => database.query(
      `UPDATE execution_lease_worker_generations
       SET installed_codex_seal_sha256 = ?
       WHERE execution_lease_uid = ?`,
    ).run(new Uint8Array(32), token.executionLeaseUid)).toThrow(
      "Worker generation Codex seal is immutable",
    );
    database.exec(
      "DROP TRIGGER execution_lease_worker_generation_codex_seal_immutable",
    );
    database.query(
      `UPDATE execution_lease_worker_generations
       SET installed_codex_seal_sha256 = ?
       WHERE execution_lease_uid = ?`,
    ).run(new Uint8Array(32), token.executionLeaseUid);
    database.exec(`
      CREATE TRIGGER execution_lease_worker_generation_codex_seal_immutable
      BEFORE UPDATE OF installed_codex_seal, installed_codex_seal_sha256
      ON execution_lease_worker_generations BEGIN
        SELECT RAISE(ABORT, 'Worker generation Codex seal is immutable');
      END;
    `);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(() => repository.findExecutionLeaseWorkerGenerationSeal(
        token.executionLeaseUid,
      )).toThrow("stored Worker generation Codex seal is invalid");
    } finally {
      repository.close();
    }
  });

test("v80 migration rejects a squatted Codex seal immutability trigger", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-trigger-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    new DurableSpaceLedgerRepository(path, () => NOW).close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER execution_lease_worker_generation_codex_seal_immutable;
      CREATE TRIGGER execution_lease_worker_generation_codex_seal_immutable
      AFTER UPDATE ON execution_lease_worker_generations BEGIN
        SELECT 1;
      END;
      PRAGMA user_version = 79;
    `);
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path, () => NOW)).toThrow(
      "schema v80 Worker generation Codex seal trigger is invalid",
    );
  });

test("v80 restart rejects a missing Codex seal immutability trigger", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-seal-missing-trigger-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    new DurableSpaceLedgerRepository(path, () => NOW).close();
    const database = new Database(path, { strict: true });
    database.exec(
      "DROP TRIGGER execution_lease_worker_generation_codex_seal_delete",
    );
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path, () => NOW)).toThrow(
      "schema v80 Worker generation Codex seal trigger is invalid",
    );
  });

test("allocates monotonic Worker generations durably without reusing a retried lease", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-generation-"));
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

      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid))
        .toBeUndefined();
      expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(1n);
      expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(2n);
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(2n);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(2n);
      expect(repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(3n);
      expect(repository.findExecutionLeaseWorkerGeneration(token.executionLeaseUid)).toBe(3n);

      repository.consumeExecutionLease(consume(token));
      expect(() =>
        repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid)
      ).toThrow("requires the current ISSUED execution");
    } finally {
      repository.close();
    }
  });

test("resolves a validated agent Turn to its optional current execution lease", () => {
    const repository = open();
    try {
      prepare(repository, { sibling: true });

      expect(repository.findAgentTurnExecution("turn_input")).toBeUndefined();
      expect(repository.findAgentTurnExecution("turn_agent")).toMatchObject({
        turn: {
          turnUid: "turn_agent",
          participantUid: "prt_agent",
          status: TurnStatus.QUEUED,
        },
        dispatch: {
          dispatchUid: "dsp_one",
          status: DispatchStatus.RUNNING,
        },
      });
      expect(
        repository.findAgentTurnExecution("turn_agent")?.currentExecutionLease,
      ).toBeUndefined();

      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      expect(repository.findAgentTurnExecution("turn_agent")).toMatchObject({
        currentExecutionLease: {
          lease: {
            executionLeaseUid: token.executionLeaseUid,
            turnUid: token.turnUid,
            dispatchUid: token.dispatchUid,
          },
          state: ExecutionLeaseState.ISSUED,
        },
      });
      expect(repository.findAgentTurnExecution("turn_sibling")).toMatchObject({
        turn: { turnUid: "turn_sibling", status: TurnStatus.QUEUED },
      });
      expect(
        repository.findAgentTurnExecution("turn_sibling")?.currentExecutionLease,
      ).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("rejects lease issuance against a changed durable provider security tuple", () => {
    const repository = open();
    try {
      prepare(repository);
      const selected = session(AgentProviderSessionPersistence.PERSISTENT);
      repository.issueAgentTurnExecutionLease(
        lease(),
        selected,
        materializedContext(),
      );
      const retry = lease();
      retry.executionLeaseUid = "exl_two";
      retry.nonce = new Uint8Array(32).fill(2);

      const changedPersistence = clone(AgentSessionSchema, selected);
      changedPersistence.providerSessionPersistence =
        AgentProviderSessionPersistence.EPHEMERAL;
      changedPersistence.providerStateRef = undefined;
      expect(() => repository.issueAgentTurnExecutionLease(
        retry,
        changedPersistence,
        materializedContext(),
      )).toThrow("cannot replace AgentSession identity");

      const changedStateRef = clone(AgentSessionSchema, selected);
      changedStateRef.providerStateRef = "spaces.test.provider-state.changed.v1";
      expect(() => repository.issueAgentTurnExecutionLease(
        retry,
        changedStateRef,
        materializedContext(),
      )).toThrow("cannot replace AgentSession identity");

      const changedProviderSession = clone(AgentSessionSchema, selected);
      changedProviderSession.providerSessionRef = "foreign-thread-changed";
      expect(() => repository.issueAgentTurnExecutionLease(
        retry,
        changedProviderSession,
        materializedContext(),
      )).toThrow("cannot replace AgentSession identity");
    } finally {
      repository.close();
    }
  });

test("atomically actor-attributes unleased queued cancellation and isolates siblings", () => {
    const repository = open();
    try {
      prepare(repository, { sibling: true });
      const sequenceBefore = repository.lastSequence("spc_alpha");

      const cancelled = repository.cancelUnleasedQueuedAgentTurn(
        "turn_agent",
        "prt_owner",
        "turn_cancelled",
      );
      expect(cancelled).toMatchObject({
        replayed: false,
        turn: {
          turnUid: "turn_agent",
          status: TurnStatus.CANCELLED,
          parts: [],
        },
        dispatch: {
          dispatchUid: "dsp_one",
          status: DispatchStatus.RUNNING,
          targets: [
            { turnUid: "turn_agent", turnStatus: TurnStatus.CANCELLED },
            { turnUid: "turn_sibling", turnStatus: TurnStatus.QUEUED },
          ],
        },
      });
      expect(cancelled.turn.startedAt).toBeUndefined();
      expect(cancelled.turn.usage).toBeUndefined();
      expect(cancelled.turn.durationMs).toBeUndefined();
      expect(cancelled.envelope).toMatchObject({
        seq: sequenceBefore + 1n,
        participantUid: "prt_owner",
        event: {
          case: "ledger",
          value: {
            event: {
              case: "turnCancelled",
              value: {
                turnUid: "turn_agent",
                dispatchStatusChanged: { status: DispatchStatus.RUNNING },
              },
            },
          },
        },
      });
      expect(repository.findTurnView("turn_sibling")?.turn?.status)
        .toBe(TurnStatus.QUEUED);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);

      const replay = repository.cancelUnleasedQueuedAgentTurn(
        "turn_agent",
        "prt_owner",
        "turn_cancelled",
      );
      expect(replay).toMatchObject({
        replayed: true,
        turn: { status: TurnStatus.CANCELLED },
        dispatch: { status: DispatchStatus.RUNNING },
      });
      expect(replay.envelope).toBeUndefined();
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
      expect(() =>
        repository.issueAgentTurnExecutionLease(
          lease(),
          session(),
          materializedContext(),
        )
      ).toThrow("queued Dispatch target");
    } finally {
      repository.close();
    }
  });

test("fails the unleased queued shortcut closed after lease issuance wins", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const sequenceBefore = repository.lastSequence("spc_alpha");

      let race: unknown;
      try {
        repository.cancelUnleasedQueuedAgentTurn(
          "turn_agent",
          "prt_owner",
          "turn_cancelled",
        );
      } catch (error) {
        race = error;
      }
      expect(race).toBeInstanceOf(AgentTurnExecutionLeaseRaceError);
      expect(race).toMatchObject({
        turnUid: "turn_agent",
        executionLeaseUid: token.executionLeaseUid,
      });
      expect(repository.findTurnView("turn_agent")?.turn?.status).toBe(TurnStatus.QUEUED);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore);
    } finally {
      repository.close();
    }
  });

test("atomically revokes an issued lease and directly cancels its queued Turn", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const sequenceBefore = repository.lastSequence("spc_alpha");

      const revoked = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
      );
      expect(revoked).toMatchObject({
        replayed: false,
        completionWon: false,
        deliveryRequired: false,
        revocation: { state: ExecutionLeaseState.REVOKED },
      });
      expect(revoked.interruption).toBeUndefined();
      expect(revoked.interruptionSha256).toBeUndefined();
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid))
        .toBeUndefined();
      expect(repository.listPendingExecutionLeaseInterruptions()).toEqual([]);
      const snapshot = repository.snapshot("spc_alpha");
      const cancelled = snapshot.turns.find((turn) => turn.turnUid === "turn_agent");
      expect(cancelled?.status).toBe(TurnStatus.CANCELLED);
      expect(cancelled?.parts).toEqual([]);
      expect(cancelled?.startedAt).toBeUndefined();
      expect(cancelled?.usage).toBeUndefined();
      expect(cancelled?.durationMs).toBeUndefined();
      expect(snapshot.dispatches.find((dispatch) => dispatch.dispatchUid === "dsp_one"))
        .toMatchObject({
          status: DispatchStatus.FAILED,
          targets: [{ turnStatus: TurnStatus.CANCELLED }],
        });
      expect(repository.findAgentSession("ags_one")?.state).toBe(AgentSessionState.READY);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
      expect(repository.replay("spc_alpha").at(-1)?.participantUid).toBe("prt_agent");
      expect(() => repository.consumeExecutionLease(consume(token))).toThrow("not ISSUED");

      const replay = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
      );
      expect(replay).toEqual({ ...revoked, replayed: true });
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
      expect(() => repository.beginAgentTurnExecutionLeaseInterruption(
        revoke("dispatch_cancelled"),
        ExecutionLeaseState.REVOKED,
      )).toThrow("replay conflicts");
    } finally {
      repository.close();
    }
  });
});
