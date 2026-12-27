import { describe, expect, test } from "bun:test";
import {
  AUTONOMY_GRANT_UID,
  AUTONOMY_HOST_UID,
  CreateGrantRequestSchema,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  GRANT_ACTOR_PARTICIPANT_UID,
  GRANT_ACTOR_PRINCIPAL_UID,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  HostWorkerExecutionCoordinator,
  NOW,
  NativeHostWorkerRelay,
  RevokeGrantRequestSchema,
  TurnStatus,
  activateGrantRevocationActor,
  admitGrantRevocationActor,
  autonomyAuthorityFixture,
  completion,
  consume,
  create,
  directories,
  createDurableAutonomyAuthority,
  generationTeardownProof,
  grantRevocationRepositoryOptions,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  prepare,
  session,
  tmpdir,
  transportTestUid,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("revoking a Grant atomically fences its issued dependent lease", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-revoke-issued-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const options = grantRevocationRepositoryOptions(fixture);
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    try {
      activateGrantRevocationActor(repository);
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      admitGrantRevocationActor(repository);
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      const revoked = repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: AUTONOMY_GRANT_UID,
          idempotencyKey: transportTestUid("idem", 1_152),
        }),
        {
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
        },
        ts(5n),
        NOW,
      );
      expect(revoked).toMatchObject({
        replayed: false,
        response: {
          grant: {
            grantUid: AUTONOMY_GRANT_UID,
            revokedByPrincipalUid: GRANT_ACTOR_PRINCIPAL_UID,
          },
        },
        leaseCutoffs: [{
          issuedBeforeConsume: true,
          deliveryRequired: false,
          revocation: { state: ExecutionLeaseState.REVOKED },
        }],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [{
          grantUid: AUTONOMY_GRANT_UID,
          executionLeaseUid: fixture.token.executionLeaseUid,
          workerGeneration: 1n,
        }],
      });
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status)
        .toBe(TurnStatus.CANCELLED);
      expect(() => repository.consumeExecutionLease(
        consume(fixture.token),
      )).toThrow();
      expect(repository.listPendingGrantGenerationTeardowns()).toHaveLength(1);
      const relay = new NativeHostWorkerRelay({
        workerStart() {
          throw new Error("unreachable");
        },
        workerAdvance() {
          throw new Error("unreachable");
        },
        workerInterrupt() {
          throw new Error("unreachable");
        },
        workerFinish() {
          throw new Error("unreachable");
        },
        workerAbort() {
          throw new Error("unreachable");
        },
        workerRecoverySuccessorTeardown(generation, digest) {
          const proof = new Uint8Array(40);
          new DataView(proof.buffer).setBigUint64(0, generation, false);
          proof.set(digest, 8);
          return proof;
        },
      });
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
      );
      expect(await coordinator.teardownGrantIssuedGeneration(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        grantUid: AUTONOMY_GRANT_UID,
        workerGeneration: 1n,
      });
      expect(repository.listPendingGrantGenerationTeardowns()).toEqual([]);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          `SELECT prior_state, terminal_state
           FROM grant_revocation_lease_cutoffs
           WHERE execution_lease_uid = ?`,
        ).get(fixture.token.executionLeaseUid)).toEqual({
          prior_state: ExecutionLeaseState.ISSUED,
          terminal_state: ExecutionLeaseState.REVOKED,
        });
      } finally {
        database.close(false);
      }
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        options,
      );
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findGrantGenerationTeardown(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        grantUid: AUTONOMY_GRANT_UID,
        workerGeneration: 1n,
      });
    } finally {
      repository.close();
    }
  });

test("Grant expiry atomically fences issued authority with system attribution", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-expiry-live-lease-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      grantRevocationRepositoryOptions(fixture),
    );
    try {
      activateGrantRevocationActor(repository);
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      const auditBefore = repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence;

      const expired = repository.materializeExpiredGrantAuthority(
        ts(95n),
        new Date(NOW.getTime() + 90_000),
      );
      expect(expired).toMatchObject({
        expiredGrantUids: [AUTONOMY_GRANT_UID],
        leaseCutoffs: [{
          issuedBeforeConsume: true,
          deliveryRequired: false,
          revocation: { state: ExecutionLeaseState.EXPIRED },
        }],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [{
          executionLeaseUid: fixture.token.executionLeaseUid,
          workerGeneration: 1n,
        }],
      });
      expect(repository.findGrant(AUTONOMY_GRANT_UID)?.revokedAt)
        .toBeUndefined();
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status)
        .toBe(TurnStatus.CANCELLED);
      expect(repository.replay("spc_alpha").at(-1)?.participantUid)
        .toBeUndefined();
      expect(repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence).toBe(auditBefore + 1n);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          `SELECT grant_count, lease_count
           FROM grant_expiry_batches`,
        ).get()).toEqual({ grant_count: 1, lease_count: 1 });
        expect(database.query(
          `SELECT COUNT(*) AS count FROM grant_expiry_lease_causes`,
        ).get()).toEqual({ count: 1 });
      } finally {
        database.close(false);
      }
      const relay = new NativeHostWorkerRelay({
        workerStart() {
          throw new Error("unreachable");
        },
        workerAdvance() {
          throw new Error("unreachable");
        },
        workerInterrupt() {
          throw new Error("unreachable");
        },
        workerFinish() {
          throw new Error("unreachable");
        },
        workerAbort() {
          throw new Error("unreachable");
        },
        workerRecoverySuccessorTeardown(generation, digest) {
          return generationTeardownProof(generation, digest);
        },
      });
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
      );
      expect(await coordinator.teardownGrantExpiryIssuedGeneration(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        workerGeneration: 1n,
      });
      expect(repository.listPendingGrantExpiryGenerationTeardowns())
        .toEqual([]);
      const restarted = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        grantRevocationRepositoryOptions(fixture),
      );
      try {
        expect(restarted.findExecutionLease(
          fixture.token.executionLeaseUid,
        )?.state).toBe(ExecutionLeaseState.EXPIRED);
        expect(restarted.findGrantExpiryGenerationTeardown(
          fixture.token.executionLeaseUid,
        )).toMatchObject({
          workerGeneration: 1n,
        });
      } finally {
        restarted.close();
      }
    } finally {
      repository.close();
    }
  });

test("Grant expiry durably arms consumed system interruption", () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-expiry-consumed-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      grantRevocationRepositoryOptions(fixture),
    );
    try {
      activateGrantRevocationActor(repository);
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      repository.consumeExecutionLease(consume(fixture.token));

      const expired = repository.materializeExpiredGrantAuthority(
        ts(95n),
        new Date(NOW.getTime() + 90_000),
      );
      expect(expired).toMatchObject({
        expiredGrantUids: [AUTONOMY_GRANT_UID],
        leaseCutoffs: [{
          issuedBeforeConsume: false,
          deliveryRequired: true,
          revocation: { state: ExecutionLeaseState.EXPIRED },
          interruption: {
            reasonRef: "lease_expired",
            workerGeneration: 1n,
            forceAt: ts(95n),
          },
        }],
        pendingGenerationTeardowns: [],
      });
      expect(expired.leaseCutoffs[0]?.requestingParticipantUid)
        .toBeUndefined();
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status)
        .toBe(TurnStatus.RUNNING);
      expect(repository.listPendingExecutionLeaseInterruptions())
        .toHaveLength(1);
      expect(() => repository.completeExecutionLease(completion())).toThrow();
      const restarted = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        grantRevocationRepositoryOptions(fixture),
      );
      try {
        expect(restarted.listPendingExecutionLeaseInterruptions())
          .toHaveLength(1);
      } finally {
        restarted.close();
      }
    } finally {
      repository.close();
    }
  });

test("RevokeGrant equality returns the expired tombstone and its cutoff", () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-expiry-revoke-equality-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      grantRevocationRepositoryOptions(fixture),
    );
    try {
      activateGrantRevocationActor(repository);
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      admitGrantRevocationActor(repository);
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      const result = repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: AUTONOMY_GRANT_UID,
          idempotencyKey: transportTestUid("idem", 1_155),
        }),
        {
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
        },
        ts(95n),
        new Date(NOW.getTime() + 90_000),
      );
      expect(result).toMatchObject({
        replayed: false,
        response: { grant: { grantUid: AUTONOMY_GRANT_UID } },
        leaseCutoffs: [],
        pendingGenerationTeardowns: [],
        precedingExpiry: {
          expiredGrantUids: [AUTONOMY_GRANT_UID],
          leaseCutoffs: [{
            revocation: { state: ExecutionLeaseState.EXPIRED },
          }],
        },
      });
      expect(result.response.grant?.revokedAt).toBeUndefined();
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.EXPIRED);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          "SELECT COUNT(*) AS count FROM grant_revocation_batches",
        ).get()).toEqual({ count: 0 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM grant_expiry_batches",
        ).get()).toEqual({ count: 1 });
      } finally {
        database.close(false);
      }
    } finally {
      repository.close();
    }
  });

test("fresh CreateGrant returns an atomic live-lease expiry cutoff", () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-create-grant-expiry-cutoff-",
    ));
    directories.push(directory);
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "host.sqlite3"),
      () => NOW,
      grantRevocationRepositoryOptions(autonomyAuthorityFixture()),
    );
    try {
      activateGrantRevocationActor(repository);
      prepare(repository);
      admitGrantRevocationActor(repository);
      expect(repository.nextAuthorityExpiryDeadline()).toBeUndefined();
      const actor = {
        principalUid: GRANT_ACTOR_PRINCIPAL_UID,
        participantUid: GRANT_ACTOR_PARTICIPANT_UID,
      };
      const expiringGrantUid = transportTestUid("grt", 1_170);
      repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          decision: GrantDecision.ALLOW,
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
          scope: create(GrantScopeSchema, {
            scope: { case: "hostWide", value: true },
          }),
          expiresAt: ts(90n),
          reason: "live authority",
          idempotencyKey: transportTestUid("idem", 1_170),
        }),
        expiringGrantUid,
        actor,
        NOW,
      );
      expect(repository.nextAuthorityExpiryDeadline()).toEqual({
        source: "grant",
        authorityUid: expiringGrantUid,
        expiresAt: ts(90n),
      });
      repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "core.grants/1",
          level: GrantLevel.WRITE,
          decision: GrantDecision.ALLOW,
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
          scope: create(GrantScopeSchema, {
            scope: { case: "hostWide", value: true },
          }),
          reason: "durable mutation authority",
          idempotencyKey: transportTestUid("idem", 1_171),
        }),
        transportTestUid("grt", 1_171),
        actor,
        NOW,
      );
      const token = lease();
      token.authorizingGrantUids = [expiringGrantUid];
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      )).toBe(1n);
      repository.consumeExecutionLease(consume(token));

      const request = create(CreateGrantRequestSchema, {
        capability: "profile.work/1",
        level: GrantLevel.WRITE,
        decision: GrantDecision.ALLOW,
        principalUid: GRANT_ACTOR_PRINCIPAL_UID,
        participantUid: GRANT_ACTOR_PARTICIPANT_UID,
        scope: create(GrantScopeSchema, {
          scope: { case: "hostWide", value: true },
        }),
        reason: "trigger fresh enforcement",
        idempotencyKey: transportTestUid("idem", 1_172),
      });
      const result = repository.createGrantIdempotent(
        request,
        transportTestUid("grt", 1_172),
        actor,
        new Date(NOW.getTime() + 90_000),
      );
      expect(result.grantExpiry).toMatchObject({
        expiredGrantUids: [expiringGrantUid],
        leaseCutoffs: [{
          issuedBeforeConsume: false,
          deliveryRequired: true,
          revocation: { state: ExecutionLeaseState.EXPIRED },
          interruption: {
            reasonRef: "lease_expired",
            workerGeneration: 1n,
          },
        }],
      });
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.nextAuthorityExpiryDeadline()).toBeUndefined();

      const replay = repository.createGrantIdempotent(
        request,
        transportTestUid("grt", 1_173),
        actor,
        new Date(NOW.getTime() + 91_000),
      );
      expect(replay.replayed).toBe(true);
      expect(replay.grantExpiry).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("one expiry batch links a shared lease to every due Grant once", () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-expiry-shared-lease-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      grantRevocationRepositoryOptions(fixture),
    );
    const grantUids = [
      transportTestUid("grt", 1_156),
      transportTestUid("grt", 1_157),
    ];
    try {
      activateGrantRevocationActor(repository);
      prepare(repository);
      admitGrantRevocationActor(repository);
      const actor = {
        principalUid: GRANT_ACTOR_PRINCIPAL_UID,
        participantUid: GRANT_ACTOR_PARTICIPANT_UID,
      };
      for (const [capability, level] of [
        ["profile.work/1", GrantLevel.READ],
        ["core.grants/1", GrantLevel.WRITE],
      ] as const) {
        repository.createGrantIdempotent(
          create(CreateGrantRequestSchema, {
            capability,
            level,
            decision: GrantDecision.ALLOW,
            principalUid: GRANT_ACTOR_PRINCIPAL_UID,
            participantUid: GRANT_ACTOR_PARTICIPANT_UID,
            scope: create(GrantScopeSchema, {
              scope: { case: "hostWide", value: true },
            }),
            expiresAt: ts(90n),
            reason: "shared expiry cause",
            idempotencyKey: transportTestUid(
              "idem",
              capability === "profile.work/1" ? 1_156 : 1_157,
            ),
          }),
          grantUids[capability === "profile.work/1" ? 0 : 1]!,
          actor,
          NOW,
        );
      }
      const token = lease();
      token.authorizingGrantUids = grantUids;
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );

      const expired = repository.materializeExpiredGrantAuthority(
        ts(95n),
        new Date(NOW.getTime() + 90_000),
      );
      expect(expired).toMatchObject({
        expiredGrantUids: grantUids,
        leaseCutoffs: [{
          revocation: { state: ExecutionLeaseState.EXPIRED },
        }],
      });
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(database.query(
          `SELECT grant_count, lease_count FROM grant_expiry_batches`,
        ).get()).toEqual({ grant_count: 2, lease_count: 1 });
        expect(database.query(
          `SELECT batch_grant.grant_uid
           FROM grant_expiry_lease_causes AS cause
           JOIN grant_expiry_batch_grants AS batch_grant
             ON batch_grant.batch_seq = cause.batch_seq
            AND batch_grant.ordinal = cause.grant_ordinal
           ORDER BY cause.cause_ordinal`,
        ).all()).toEqual(grantUids.map((grant_uid) => ({ grant_uid })));
      } finally {
        database.close(false);
      }
      expect(repository.materializeExpiredGrantAuthority(
        ts(96n),
        new Date(NOW.getTime() + 91_000),
      )).toMatchObject({
        expiredGrantUids: [],
        leaseCutoffs: [],
      });
      const restarted = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        grantRevocationRepositoryOptions(fixture),
      );
      restarted.close();
    } finally {
      repository.close();
    }
  });
});
