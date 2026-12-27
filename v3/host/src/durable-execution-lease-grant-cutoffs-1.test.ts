import { describe, expect, test } from "bun:test";
import {
  AUTONOMY_GRANT_UID,
  AUTONOMY_HOST_UID,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  GRANT_ACTOR_PARTICIPANT_UID,
  GRANT_ACTOR_PRINCIPAL_UID,
  NOW,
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
  grantRevocationRepositoryOptions,
  join,
  materializedContext,
  mkdtempSync,
  prepare,
  prepareAutonomyRecoverySuccessor,
  recoverySuccessorEvidenceRegistry,
  session,
  tmpdir,
  transportTestUid,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("revoking a Grant durably arms consumed dependent interruption", () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-revoke-consumed-",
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
      repository.consumeExecutionLease(consume(fixture.token));

      const revoked = repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: AUTONOMY_GRANT_UID,
          idempotencyKey: transportTestUid("idem", 1_153),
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
        leaseCutoffs: [{
          issuedBeforeConsume: false,
          deliveryRequired: true,
          revocation: { state: ExecutionLeaseState.REVOKED },
          interruption: {
            reasonRef: "grant_revoked",
            workerGeneration: 1n,
            forceAt: ts(5n),
          },
        }],
        pendingGenerationTeardowns: [],
      });
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status)
        .toBe(TurnStatus.RUNNING);
      expect(repository.findExecutionLeaseInterruption(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        request: { reasonRef: "grant_revoked" },
        interruption: { workerGeneration: 1n },
      });
      expect(() => repository.completeExecutionLease(
        completion(),
      )).toThrow();
      const replay = repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: AUTONOMY_GRANT_UID,
          idempotencyKey: transportTestUid("idem", 1_153),
        }),
        {
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
        },
        ts(4n),
        NOW,
      );
      expect(replay).toMatchObject({
        replayed: true,
        grantAuditEnvelopes: [],
        leaseCutoffs: [{
          replayed: true,
          deliveryRequired: true,
          interruption: { reasonRef: "grant_revoked" },
        }],
      });

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
      expect(repository.listPendingExecutionLeaseInterruptions())
        .toHaveLength(1);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status)
        .toBe(TurnStatus.RUNNING);
    } finally {
      repository.close();
    }
  });

test("Grant revocation rolls back without recovery-successor cleanup proof", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-revoke-recovery-proof-required-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const evidence = recoverySuccessorEvidenceRegistry();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      ...grantRevocationRepositoryOptions(fixture),
      providerTerminalEvidenceValidators: evidence.registry,
    });
    try {
      activateGrantRevocationActor(repository);
      const prepared = await prepareAutonomyRecoverySuccessor(
        repository,
        fixture,
        evidence.evidenceSchemaSha256,
        evidence.registry,
        false,
      );
      admitGrantRevocationActor(repository);
      const auditBefore = repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence;
      expect(() => repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid: AUTONOMY_GRANT_UID,
          idempotencyKey: transportTestUid("idem", 1_154),
        }),
        {
          principalUid: GRANT_ACTOR_PRINCIPAL_UID,
          participantUid: GRANT_ACTOR_PARTICIPANT_UID,
        },
        ts(5n),
        NOW,
      )).toThrow("lacks cleanup proof");
      expect(repository.findGrant(AUTONOMY_GRANT_UID)?.revokedAt)
        .toBeUndefined();
      expect(repository.findExecutionLease(
        prepared.successor.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.ISSUED);
      expect(repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence).toBe(auditBefore);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect((database.query(
          "SELECT COUNT(*) AS count FROM grant_revocation_batches",
        ).get() as { count: number }).count).toBe(0);
      } finally {
        database.close(false);
      }
    } finally {
      repository.close();
    }
  });

test("Grant expiry rolls its complete due batch back without recovery proof", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-grant-expiry-recovery-proof-required-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const evidence = recoverySuccessorEvidenceRegistry();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      ...grantRevocationRepositoryOptions(fixture),
      providerTerminalEvidenceValidators: evidence.registry,
    });
    try {
      activateGrantRevocationActor(repository);
      const prepared = await prepareAutonomyRecoverySuccessor(
        repository,
        fixture,
        evidence.evidenceSchemaSha256,
        evidence.registry,
        false,
      );
      const auditBefore = repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence;
      expect(() => repository.materializeExpiredGrantAuthority(
        ts(95n),
        new Date(NOW.getTime() + 90_000),
      )).toThrow("lacks cleanup proof");
      expect(repository.findGrant(AUTONOMY_GRANT_UID)?.revokedAt)
        .toBeUndefined();
      expect(repository.findExecutionLease(
        prepared.successor.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.ISSUED);
      expect(repository.grantAuditStreamBoundary(
        AUTONOMY_HOST_UID,
      ).lastSequence).toBe(auditBefore);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect((database.query(
          "SELECT COUNT(*) AS count FROM grant_expiry_batches",
        ).get() as { count: number }).count).toBe(0);
      } finally {
        database.close(false);
      }
    } finally {
      repository.close();
    }
  });
});
