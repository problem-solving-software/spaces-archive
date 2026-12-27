import { describe, expect, test } from "bun:test";
import {
  AUTONOMY_ASK_UID,
  AUTONOMY_GRANT_UID,
  AUTONOMY_SESSION_UID,
  AgentProviderSessionPersistence,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  ContentPartSchema,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionObligationsSchema,
  NOW,
  ReportAgentTurnProgressRequestSchema,
  TextPartSchema,
  TurnPartAddedSchema,
  autonomyAuthorityFixture,
  autonomyRepositoryOptions,
  canonicalProtoBytes,
  completion,
  consume,
  create,
  directories,
  createDurableAutonomyAuthority,
  createHash,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  session,
  tmpdir,
  ts,
  usageReport,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("rejects autonomy-tagged issuance without a trusted resolver", () => {
    const repository = open();
    try {
      const fixture = autonomyAuthorityFixture();
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
      });
      expect(() => repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      )).toThrow("no trusted authority resolver");
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )).toBeUndefined();
      expect(repository.findAgentTurnExecution("turn_agent")
        ?.currentExecutionLease).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("rejects resolver-only autonomy authority without atomic Ask-created truth", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-resolver-only-"));
    directories.push(directory);
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "host.sqlite3"),
      () => NOW,
      { autonomyLeaseAuthorityResolver: fixture.resolver },
    );
    try {
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
      });
      expect(() => repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      )).toThrow("lacks exact durable Ask-created session truth");
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("rejects an untagged lease for an autonomy-tagged Dispatch", () => {
    const repository = open();
    try {
      prepare(repository, { autonomySessionUid: "aut_one" });
      expect(() => repository.issueAgentTurnExecutionLease(
        lease(),
        session(),
        materializedContext(),
      )).toThrow("requires an autonomy-tagged ExecutionLease");
      expect(repository.findExecutionLease("exl_one")).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("rejects widened or stale autonomy authority without durable drift", () => {
    const cases: Array<{
      readonly name: string;
      readonly mutate: (
        fixture: ReturnType<typeof autonomyAuthorityFixture>,
      ) => void;
    }> = [
      {
        name: "wrong mission",
        mutate: ({ token }) => {
          token.missionDigestSha256 = new Uint8Array(32).fill(2);
        },
      },
      {
        name: "wider path",
        mutate: ({ token }) => {
          token.authority!.workspacePathPrefixes = ["/outside"];
          token.authoritySha256 = createHash("sha256")
            .update(canonicalProtoBytes(
              ExecutionAuthoritySchema,
              token.authority!,
            ))
            .digest();
        },
      },
      {
        name: "revoked Grant",
        mutate: ({ grant }) => {
          grant.revokedAt = ts();
          grant.revokedByPrincipalUid = "pri_00000000000070008000000000000001";
        },
      },
      {
        name: "Grant shorter than session",
        mutate: ({ grant }) => {
          grant.expiresAt = ts(80n);
        },
      },
      {
        name: "forged approval Ask",
        mutate: ({ token }) => {
          token.approvalAskUid = "ask_forged";
        },
      },
    ];
    for (const item of cases) {
      const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-deny-"));
      directories.push(directory);
      const fixture = autonomyAuthorityFixture();
      item.mutate(fixture);
      const repository = new DurableSpaceLedgerRepository(
        join(directory, "host.sqlite3"),
        () => NOW,
        autonomyRepositoryOptions(fixture),
      );
      try {
        prepare(repository, {
          autonomySessionUid: fixture.autonomySession.autonomySessionUid,
          beforeDispatch: () =>
            createDurableAutonomyAuthority(repository, fixture),
        });
        expect(
          () => repository.issueAgentTurnExecutionLease(
            fixture.token,
            session(),
            materializedContext(),
          ),
          item.name,
        ).toThrow();
        expect(repository.findExecutionLease("exl_one"), item.name)
          .toBeUndefined();
        expect(
          repository.findAgentTurnExecution("turn_agent")
            ?.currentExecutionLease,
          item.name,
        ).toBeUndefined();
      } finally {
        repository.close();
      }
    }
  });

test("persists and revalidates exact autonomy authority across restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture(10_000n);
    fixture.token.expiresAt = ts(9n);
    let clock = NOW;
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => clock,
      autonomyRepositoryOptions(fixture),
    );
    try {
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
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => clock,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      clock = new Date(NOW.getTime() + 5_000);
      expect(repository.consumeExecutionLease(consume(fixture.token))).toMatchObject({
        state: ExecutionLeaseState.CONSUMED,
        lease: {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          approvalAskUid: AUTONOMY_ASK_UID,
          authorizingGrantUids: [AUTONOMY_GRANT_UID],
        },
      });
      repository.close();
      const durable = new Database(path, { readonly: true, strict: true });
      expect(durable.query(
        `SELECT last_activity_seconds, effective_deadline_seconds,
                revision_count
         FROM autonomy_session_liveness
         WHERE autonomy_session_uid = ?`,
      ).get(AUTONOMY_SESSION_UID)).toEqual({
        last_activity_seconds: Number(ts(5n).seconds),
        effective_deadline_seconds: Number(ts(15n).seconds),
        revision_count: 2,
      });
      expect(durable.query(
        `SELECT kind, revision_count, execution_lease_uid
         FROM autonomy_session_activities`,
      ).get()).toEqual({
        kind: 1,
        revision_count: 2,
        execution_lease_uid: fixture.token.executionLeaseUid,
      });
      durable.close(false);
      repository = new DurableSpaceLedgerRepository(
        path,
        () => clock,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.CONSUMED);
      repository.close();
      const tampered = new Database(path, { strict: true });
      tampered.exec(`
        DROP TRIGGER autonomy_session_activities_delete;
        DELETE FROM autonomy_session_activities;
      `);
      tampered.close(false);
      expect(() =>
        new DurableSpaceLedgerRepository(
          path,
          () => clock,
          autonomyRepositoryOptions(fixture),
        )
      ).toThrow("AutonomySession version history is invalid");
    } finally {
      repository.close();
    }
  });

test("advances autonomy activity only for fresh effect progress and usage", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-activity-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture(10_000n);
    fixture.token.expiresAt = ts(9n);
    fixture.token.authority!.resources!.maximumTokenCount = 100n;
    fixture.token.authority!.obligations = create(ExecutionObligationsSchema, {
      reportUsage: true,
    });
    fixture.token.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        fixture.token.authority!,
      ))
      .digest();
    let clock = NOW;
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => clock,
      autonomyRepositoryOptions(fixture),
    );
    try {
      prepare(repository, {
        autonomySessionUid: AUTONOMY_SESSION_UID,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      clock = new Date(NOW.getTime() + 5_000);
      repository.consumeExecutionLease(consume(fixture.token));
      repository.bindAgentSessionProvider(create(
        BindAgentSessionProviderRequestSchema,
        {
          executionLeaseUid: fixture.token.executionLeaseUid,
          providerSessionRef: "foreign-autonomy-activity",
          idempotencyKey: "bind-autonomy-activity",
          providerSessionPersistence:
            AgentProviderSessionPersistence.EPHEMERAL,
        },
      ));
      const part = create(ContentPartSchema, {
        part: {
          case: "text",
          value: create(TextPartSchema, { text: "working" }),
        },
      });
      const progress = create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: fixture.token.executionLeaseUid,
        progressSeq: 1n,
        progress: create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: create(TurnPartAddedSchema, {
              turnUid: fixture.token.turnUid!,
              partIndex: 0,
              part,
            }),
          },
        }),
      });
      clock = new Date(NOW.getTime() + 6_000);
      const firstProgress = repository.reportAgentTurnProgress(progress);
      clock = new Date(NOW.getTime() + 7_000);
      expect(repository.reportAgentTurnProgress(progress)).toEqual(
        firstProgress,
      );
      repository.reportAgentTurnProgress(create(
        ReportAgentTurnProgressRequestSchema,
        {
          executionLeaseUid: fixture.token.executionLeaseUid,
          progressSeq: 2n,
          progress: create(AgentTurnProgressSchema, {
            progress: {
              case: "heartbeat",
              value: create(AgentTurnHeartbeatSchema),
            },
          }),
        },
      ));
      clock = new Date(NOW.getTime() + 8_000);
      const usage = usageReport(2n, 1n, "autonomy-usage-one");
      const firstUsage = repository.reportAgentTurnLeaseUsage(
        fixture.token.workerRef,
        usage,
      );
      clock = new Date(NOW.getTime() + 8_500);
      expect(repository.reportAgentTurnLeaseUsage(
        fixture.token.workerRef,
        usage,
      )).toEqual(firstUsage);
      fixture.changeRevision();
      expect(() =>
        repository.reportAgentTurnProgress(create(
          ReportAgentTurnProgressRequestSchema,
          {
            executionLeaseUid: fixture.token.executionLeaseUid,
            progressSeq: 3n,
            progress: create(AgentTurnProgressSchema, {
              progress: {
                case: "partDelta",
                value: {
                  $typeName: "spaces.v1.TurnPartDelta",
                  turnUid: fixture.token.turnUid!,
                  partIndex: 0,
                  appendText: "!",
                },
              },
            }),
          },
        ))
      ).toThrow("live autonomy authority differs");
      fixture.restoreRevision();
      clock = new Date(NOW.getTime() + 10_000);
      expect(repository.materializeExpiredAutonomySessions(
        ts(11n),
        clock,
      )).toEqual([]);
      clock = new Date(NOW.getTime() + 18_000);
      expect(() =>
        repository.reportAgentTurnProgress(create(
          ReportAgentTurnProgressRequestSchema,
          {
            executionLeaseUid: fixture.token.executionLeaseUid,
            progressSeq: 3n,
            progress: create(AgentTurnProgressSchema, {
              progress: {
                case: "partDelta",
                value: {
                  $typeName: "spaces.v1.TurnPartDelta",
                  turnUid: fixture.token.turnUid!,
                  partIndex: 0,
                  appendText: "!",
                },
              },
            }),
          },
        ))
      ).toThrow("lacks exact durable Ask-created session truth");

      repository.close();
      const durable = new Database(path, { readonly: true, strict: true });
      expect(durable.query(
        `SELECT last_activity_seconds, effective_deadline_seconds,
                revision_count
         FROM autonomy_session_liveness`,
      ).get()).toEqual({
        last_activity_seconds: Number(ts(8n).seconds),
        effective_deadline_seconds: Number(ts(18n).seconds),
        revision_count: 4,
      });
      expect(durable.query(
        `SELECT kind FROM autonomy_session_activities
         ORDER BY revision_count`,
      ).all()).toEqual([{ kind: 1 }, { kind: 2 }, { kind: 3 }]);
      expect(durable.query(
        `SELECT autonomy_activity_required
         FROM agent_turn_progress ORDER BY progress_seq`,
      ).all()).toEqual([
        { autonomy_activity_required: 1 },
        { autonomy_activity_required: 0 },
      ]);
      durable.close(false);
      repository = new DurableSpaceLedgerRepository(
        path,
        () => clock,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.integrityCheck()).toBe("ok");
      repository.close();
      const malformedProgress = create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: fixture.token.executionLeaseUid,
        progressSeq: 1n,
      });
      const malformedProgressBytes = canonicalProtoBytes(
        ReportAgentTurnProgressRequestSchema,
        malformedProgress,
      );
      const malformedProgressSha256 = createHash("sha256")
        .update(malformedProgressBytes)
        .digest();
      const malformed = new Database(path, { strict: true });
      const originalProgress = malformed.query(
        `SELECT request, request_sha256
         FROM agent_turn_progress
         WHERE execution_lease_uid = ? AND progress_seq = ?`,
      ).get(
        fixture.token.executionLeaseUid,
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]),
      ) as { request: Uint8Array; request_sha256: Uint8Array };
      malformed.query(
        `UPDATE agent_turn_progress
         SET request = ?, request_sha256 = ?
         WHERE execution_lease_uid = ? AND progress_seq = ?`,
      ).run(
        malformedProgressBytes,
        malformedProgressSha256,
        fixture.token.executionLeaseUid,
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]),
      );
      malformed.close(false);
      expect(() =>
        new DurableSpaceLedgerRepository(
          path,
          () => clock,
          autonomyRepositoryOptions(fixture),
        )
      ).toThrow("has no recognized progress arm");
      const restored = new Database(path, { strict: true });
      restored.query(
        `UPDATE agent_turn_progress
         SET request = ?, request_sha256 = ?
         WHERE execution_lease_uid = ? AND progress_seq = ?`,
      ).run(
        originalProgress.request,
        originalProgress.request_sha256,
        fixture.token.executionLeaseUid,
        new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]),
      );
      restored.close(false);
      const legacy = new Database(path, { strict: true });
      legacy.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        DROP TABLE autonomy_session_activities;
        DROP TABLE work_dispatch_bindings;
        PRAGMA user_version = 41;
      `);
      legacy.close(false);
      expect(() =>
        new DurableSpaceLedgerRepository(
          path,
          () => clock,
          autonomyRepositoryOptions(fixture),
        )
      ).toThrow("refuses to fabricate ordering for legacy autonomy activity");
    } finally {
      repository.close();
    }
  });

test("records completion-only autonomy usage once without replay refresh", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-completion-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture(10_000n);
    fixture.token.expiresAt = ts(9n);
    let clock = NOW;
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => clock,
      autonomyRepositoryOptions(fixture),
    );
    try {
      prepare(repository, {
        autonomySessionUid: AUTONOMY_SESSION_UID,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      clock = new Date(NOW.getTime() + 5_000);
      repository.consumeExecutionLease(consume(fixture.token));
      clock = new Date(NOW.getTime() + 8_000);
      const request = completion("autonomy complete");
      const response = repository.completeExecutionLease(request);
      clock = new Date(NOW.getTime() + 8_500);
      expect(repository.completeExecutionLease(request)).toEqual(response);

      repository.close();
      const durable = new Database(path, { readonly: true, strict: true });
      expect(durable.query(
        `SELECT last_activity_seconds, effective_deadline_seconds,
                revision_count
         FROM autonomy_session_liveness`,
      ).get()).toEqual({
        last_activity_seconds: Number(ts(8n).seconds),
        effective_deadline_seconds: Number(ts(18n).seconds),
        revision_count: 3,
      });
      expect(durable.query(
        `SELECT kind FROM autonomy_session_activities
         ORDER BY revision_count`,
      ).all()).toEqual([{ kind: 1 }, { kind: 4 }]);
      durable.close(false);
      repository = new DurableSpaceLedgerRepository(
        path,
        () => clock,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });
});
