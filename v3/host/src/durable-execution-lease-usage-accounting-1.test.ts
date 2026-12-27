import {
  describe,
  expect,
  test,
} from "bun:test";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseState,
  MAXIMUM_WORKER_BODY_BYTES,
  NOW,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageAccountingSource,
  UsageQueryScopeSchema,
  UsageTotalsSchema,
  canonicalProtoBytes,
  clone,
  completion,
  consume,
  create,
  directories,
  join,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  pricedUsageLease,
  pricingCatalog,
  revoke,
  session,
  tmpdir,
  ts,
  usageLease,
  usageReport,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("accepts one cutoff-bound revocation settlement and folds it into cancellation", () => {
    let now = NOW;
    const repository = open(() => now);
    try {
      prepare(repository);
      const token = usageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(20n, 10n, "usage-before-cutoff"),
      );
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        31n,
        ts(5n),
      );
      const binding = {
        workerGeneration: 31n,
        interruptionSha256: interrupted.interruptionSha256!,
      };
      const settlement = usageReport(60n, 40n, "usage-settlement");
      settlement.settlementAfterRevocation = true;
      now = new Date(NOW.getTime() + 1_000);
      const accepted = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        settlement,
        binding,
      );
      expect(accepted).toMatchObject({
        attribution: {
          usageRevisionCount: 2,
          cumulativeUsage: {
            promptTokenCount: 60n,
            completionTokenCount: 40n,
          },
          occurredAt: ts(),
          accountedAt: ts(1n),
          terminal: false,
        },
        stopRequired: true,
      });
      const secondSettlement = usageReport(60n, 40n, "usage-settlement-two");
      secondSettlement.settlementAfterRevocation = true;
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        secondSettlement,
        binding,
      )).toThrow();

      now = new Date(NOW.getTime() + 2_000);
      const acknowledgement = create(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          interruptionSha256: interrupted.interruptionSha256!,
          idempotencyKey: "interrupt-with-usage-settlement",
          cleanupDisposition:
            ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
        },
      );
      const finalized = repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        31n,
        now,
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        turn: {
          status: TurnStatus.CANCELLED,
          usage: {
            promptTokenCount: 60n,
            completionTokenCount: 40n,
          },
        },
      });
      expect(repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        settlement,
        binding,
      )).toEqual(accepted);
      expect(() => repository.reportAgentTurnLeaseUsage(
        "worker.other",
        settlement,
        binding,
      )).toThrow("replay is outside the consumed lease authority");
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        Object.assign(
          usageReport(61n, 40n, "usage-after-finalization"),
          { settlementAfterRevocation: true },
        ),
        binding,
      )).toThrow();
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("confirms a committed over-cap ordinary report after its acknowledgement is lost", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = usageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const ordinary = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(70n, 40n, "usage:ordinary-overrun"),
      );
      expect(ordinary.stopRequired).toBe(true);

      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        32n,
        ts(5n),
      );
      const binding = {
        workerGeneration: 32n,
        interruptionSha256: interrupted.interruptionSha256!,
      };
      const widened = usageReport(71n, 40n, "usage:ordinary-overrun:widened");
      widened.settlementAfterRevocation = true;
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        widened,
        binding,
      )).toThrow("settlement exceeds signed lease caps");

      const confirmation = usageReport(
        70n,
        40n,
        "usage:ordinary-overrun:settlement",
      );
      confirmation.settlementAfterRevocation = true;
      const accepted = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        confirmation,
        binding,
      );
      expect(accepted).toMatchObject({
        attribution: {
          usageRevisionCount: 2,
          cumulativeUsage: {
            promptTokenCount: 70n,
            completionTokenCount: 40n,
          },
        },
        stopRequired: true,
      });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("prices one cutoff-bound settlement from the frozen lease basis", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-priced-settlement-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let now = NOW;
    let repository = new DurableSpaceLedgerRepository(path, () => now, {
      usagePricingCatalog: pricingCatalog(),
    });
    try {
      prepare(repository);
      const token = pricedUsageLease(200n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(20n, 10n, "priced-before-cutoff"),
      );
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        51n,
        ts(5n),
      );
      const settlement = usageReport(60n, 40n, "priced-settlement");
      settlement.settlementAfterRevocation = true;
      now = new Date(NOW.getTime() + 1_000);
      expect(repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        settlement,
        {
          workerGeneration: 51n,
          interruptionSha256: interrupted.interruptionSha256!,
        },
      )).toMatchObject({
        attribution: {
          cumulativeUsage: {
            promptTokenCount: 60n,
            completionTokenCount: 40n,
            cost: { currencyRef: "USD", amountMicros: 140n },
          },
          costSource: UsageAccountingSource.HOST_ESTIMATED,
          occurredAt: ts(),
          accountedAt: ts(1n),
        },
        stopRequired: true,
      });
      const acknowledgement = create(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          interruptionSha256: interrupted.interruptionSha256!,
          idempotencyKey: "priced-interruption-finalization",
          cleanupDisposition:
            ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
        },
      );
      now = new Date(NOW.getTime() + 2_000);
      expect(repository.acknowledgeAgentTurnExecutionLeaseInterruption(
        acknowledgement,
        51n,
        now,
      ).turn?.usage?.cost).toMatchObject({
        currencyRef: "USD",
        amountMicros: 140n,
      });
      const scope = create(UsageQueryScopeSchema, {
        subject: { case: "hostWide", value: true },
      });
      expect(repository.getUsageTotals({ scope }).costs[0]).toMatchObject({
        amountMicros: 140n,
        estimatedAmountMicros: 140n,
      });
      const accepted = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        settlement,
        {
          workerGeneration: 51n,
          interruptionSha256: interrupted.interruptionSha256!,
        },
      );
      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => now);
      expect(canonicalProtoBytes(
        ReportUsageResponseSchema,
        repository.reportAgentTurnLeaseUsage(
          token.workerRef,
          settlement,
          {
            workerGeneration: 51n,
            interruptionSha256: interrupted.interruptionSha256!,
          },
        ),
      )).toEqual(canonicalProtoBytes(ReportUsageResponseSchema, accepted));
      expect(repository.getUsageTotals({ scope }).costs[0]).toMatchObject({
        amountMicros: 140n,
        estimatedAmountMicros: 140n,
      });
    } finally {
      repository.close();
    }
  });

test("rejects revocation settlement at the force deadline and above signed caps", () => {
    let now = NOW;
    const repository = open(() => now);
    try {
      prepare(repository);
      const token = usageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        32n,
        ts(5n),
      );
      const binding = {
        workerGeneration: 32n,
        interruptionSha256: interrupted.interruptionSha256!,
      };
      now = new Date(NOW.getTime() + 1_000);
      const aboveCap = usageReport(61n, 40n, "usage-settlement-above-cap");
      aboveCap.settlementAfterRevocation = true;
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        aboveCap,
        binding,
      )).toThrow("exceeds signed lease caps");
      expect(() => repository.reportAgentTurnLeaseUsage(
        "worker.other",
        Object.assign(
          usageReport(60n, 40n, "usage-settlement-wrong-worker"),
          { settlementAfterRevocation: true },
        ),
        binding,
      )).toThrow("outside the consumed lease authority");
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        Object.assign(
          usageReport(60n, 40n, "usage-settlement-wrong-generation"),
          { settlementAfterRevocation: true },
        ),
        { ...binding, workerGeneration: 33n },
      )).toThrow("lost its interruption binding");

      now = new Date(NOW.getTime() + 5_000);
      const atDeadline = usageReport(60n, 40n, "usage-settlement-at-deadline");
      atDeadline.settlementAfterRevocation = true;
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        atDeadline,
        binding,
      )).toThrow("missed its durable window");
      const durableTurn = repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === token.turnUid,
      );
      expect(durableTurn?.status).toBe(TurnStatus.RUNNING);
      expect(durableTurn?.usage).toBeUndefined();
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("enforces the advertised private usage-report byte limit exactly", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = usageLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));

      const requestAtLength = (length: number) => {
        const request = usageReport(1n, 1n, "x");
        request.idempotencyKey = "x".repeat(length);
        return request;
      };
      let low = 1;
      let high = MAXIMUM_WORKER_BODY_BYTES;
      let exact = requestAtLength(1);
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = requestAtLength(middle);
        const size = canonicalProtoBytes(
          ReportUsageRequestSchema,
          candidate,
        ).byteLength;
        if (size === MAXIMUM_WORKER_BODY_BYTES) {
          exact = candidate;
          break;
        }
        if (size < MAXIMUM_WORKER_BODY_BYTES) low = middle + 1;
        else high = middle - 1;
      }
      expect(canonicalProtoBytes(ReportUsageRequestSchema, exact).byteLength)
        .toBe(MAXIMUM_WORKER_BODY_BYTES);
      expect(repository.reportAgentTurnLeaseUsage(token.workerRef, exact))
        .toMatchObject({ attribution: { usageRevisionCount: 1 } });

      const oversized = clone(ReportUsageRequestSchema, exact);
      oversized.idempotencyKey += "x";
      expect(canonicalProtoBytes(ReportUsageRequestSchema, oversized).byteLength)
        .toBe(MAXIMUM_WORKER_BODY_BYTES + 1);
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        oversized,
      )).toThrow("exceeds the Worker body limit");
      expect(repository.latestUsageAttribution(token.turnUid!)?.usageRevisionCount)
        .toBe(1);
    } finally {
      repository.close();
    }
  });

test("reads latest and snapshot-paged token attribution without double counting", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-usage-reads-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let readNow = new Date(NOW.getTime() + 20_000);
    let repository = new DurableSpaceLedgerRepository(path, () => readNow);
    const token = usageLease(1_000n);
    const scope = create(UsageQueryScopeSchema, {
      subject: { case: "hostWide", value: true },
    });
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(40n, 20n, "usage-read-one"),
      );
      readNow = new Date(NOW.getTime() + 10_000);
      repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(60n, 30n, "usage-read-two"),
      );
      repository.close();
      const downgraded = new Database(path, { strict: true });
      downgraded.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        PRAGMA user_version = 25;
      `);
      downgraded.close(false);
      repository = new DurableSpaceLedgerRepository(path, () => readNow);
      expect(repository.usageAccountingSequence()).toBe(2n);
      const firstPage = repository.listUsageAttributions({
        scope,
        includeSuperseded: true,
        limit: 1,
      });
      expect(firstPage.attributions.map((value) =>
        value.usageRevisionCount
      )).toEqual([2]);
      expect(firstPage.snapshotSequence).toBe(2n);
      expect(firstPage.next).toBeDefined();

      const finalCompletion = completion();
      readNow = new Date(NOW.getTime() + 5_000);
      finalCompletion.finalLeaseCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 30n,
      });
      repository.completeExecutionLease(finalCompletion);
      const secondPage = repository.listUsageAttributions({
        scope,
        includeSuperseded: true,
        limit: 10,
        snapshotSequence: firstPage.snapshotSequence,
        after: firstPage.next!,
      });
      expect(secondPage.attributions.map((value) =>
        value.usageRevisionCount
      )).toEqual([1]);
      expect(repository.latestUsageAttribution(token.turnUid!)).toMatchObject({
        usageRevisionCount: 3,
        terminal: true,
        cumulativeUsage: {
          promptTokenCount: 60n,
          completionTokenCount: 30n,
        },
      });
      expect(repository.listUsageAttributions({
        scope,
        includeSuperseded: false,
        limit: 10,
      }).attributions.map((value) =>
        value.usageRevisionCount
      )).toEqual([3]);
      expect(repository.listUsageAttributions({
        scope,
        occurredFromAt: ts(15n),
        occurredBeforeAt: ts(25n),
        includeSuperseded: false,
        limit: 10,
      }).attributions).toEqual([]);
      expect(repository.getUsageTotals({ scope })).toEqual({
        $typeName: "spaces.v1.UsageTotals",
        promptTokenCount: 60n,
        completionTokenCount: 30n,
        cachedPromptTokenCount: 0n,
        estimatedPromptTokenCount: 0n,
        estimatedCompletionTokenCount: 0n,
        costs: [],
        turnCount: 1n,
      });
      expect(repository.listUsageAttributions({
        scope,
        occurredFromAt: ts(),
        occurredBeforeAt: ts(30n),
        includeSuperseded: true,
        limit: 10,
      }).attributions).toHaveLength(3);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => readNow);
      expect(repository.latestUsageAttribution(token.turnUid!)).toMatchObject({
        usageRevisionCount: 3,
        terminal: true,
      });
      expect(repository.getUsageTotals({ scope }).turnCount).toBe(1n);
      expect(repository.integrityCheck()).toBe("ok");

      repository.close();
      const database = new Database(path, { strict: true });
      database.query(
        `UPDATE usage_accounting_entries
         SET prompt_token_delta = zeroblob(8)
         WHERE turn_uid = ? AND revision_count = 2`,
      ).run(token.turnUid!);
      database.close(false);
      repository = new DurableSpaceLedgerRepository(path, () => readNow);
      expect(repository.listUsageAttributions({
        scope,
        allowedSpaceUids: new Set(),
        includeSuperseded: true,
        limit: 10,
      }).attributions).toEqual([]);
      expect(repository.getUsageTotals({
        scope,
        allowedSpaceUids: new Set(),
      })).toEqual(create(UsageTotalsSchema));
      expect(() => repository.listUsageAttributions({
        scope,
        includeSuperseded: true,
        limit: 10,
      })).toThrow("lost its cumulative delta");

      repository.close();
      const missingProjection = new Database(path, { strict: true });
      missingProjection.query(
        `DELETE FROM usage_accounting_entries
         WHERE turn_uid = ? AND revision_count = 2`,
      ).run(token.turnUid!);
      missingProjection.close(false);
      expect(() => new DurableSpaceLedgerRepository(path, () => readNow))
        .toThrow("usage accounting projection lost contiguous canonical coverage");
    } finally {
      repository.close();
    }
  });

test("fails usage-report replay closed when its durable request hash is tampered", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-usage-tamper-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    const token = usageLease();
    const request = usageReport(1n, 2n, "usage-tampered");
    prepare(repository);
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    repository.reportAgentTurnLeaseUsage("worker.test", request);
    repository.close();

    const database = new Database(path, { strict: true });
    database.query(
      `UPDATE execution_lease_usage_reports
       SET request_sha256 = zeroblob(32)
       WHERE execution_lease_uid = ? AND idempotency_key = ?`,
    ).run(token.executionLeaseUid, request.idempotencyKey);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(() =>
        repository.reportAgentTurnLeaseUsage("worker.test", request)
      ).toThrow("replay conflicts");
    } finally {
      repository.close();
    }
  });
});
