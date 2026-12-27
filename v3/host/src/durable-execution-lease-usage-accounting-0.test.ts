import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnProviderBindingSchema,
  BindAgentSessionProviderRequestSchema,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  HostProviderUsageReconciliationService,
  HostUsagePricingCatalog,
  MonetaryAmountSchema,
  NOW,
  ProviderUsageEvidenceValidatorRegistry,
  RecordAgentTurnProviderUsageRequestSchema,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageAccountingSource,
  UsageQueryScopeSchema,
  UsageTotalsSchema,
  bindProviderTurn,
  canonicalProtoBytes,
  clone,
  completion,
  consume,
  create,
  directories,
  createHash,
  fromBinary,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  pricedUsageLease,
  pricingCatalog,
  session,
  tmpdir,
  ts,
  usageLease,
  usageReport,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("consumes by exact CAS before emitting TurnStarted and rejects replay", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const wrong = consume(token);
      wrong.nonce = new Uint8Array([9]);
      expect(() => repository.consumeExecutionLease(wrong)).toThrow("binding mismatch");
      expect(repository.lastSequence("spc_alpha")).toBe(2n);

      const response = repository.consumeExecutionLease(consume(token));
      expect(response.state).toBe(ExecutionLeaseState.CONSUMED);
      expect(response.materializedContext).toEqual(materializedContext());
      expect(response.agentSession?.state).toBe(AgentSessionState.RUNNING);
      expect(response.acknowledgedProgressSeq).toBe(0n);
      expect(response.acknowledgedTurn?.status).toBe(TurnStatus.RUNNING);
      expect(response.acknowledgedTurn?.parts).toEqual([]);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === "turn_agent"
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.findAgentSession("ags_one")?.state).toBe(AgentSessionState.RUNNING);
      expect(() => repository.consumeExecutionLease(consume(token))).toThrow("not ISSUED");
      expect(repository.lastSequence("spc_alpha")).toBe(3n);
    } finally {
      repository.close();
    }
  });

test("durably reports monotonic lease-local usage with exact replay and derived attribution", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-usage-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    const token = usageLease(130n);
    const firstRequest = usageReport(60n, 40n, "usage-one");
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));

      expect(() => repository.completeExecutionLease(completion())).toThrow(
        "nonzero completion usage must equal the last structured report",
      );
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state).toBe(
        ExecutionLeaseState.CONSUMED,
      );
      expect(() =>
        repository.reportAgentTurnLeaseUsage("worker.other", firstRequest)
      ).toThrow("outside the consumed lease authority");
      const missingEvidence = create(ReportUsageRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 1n,
          completionTokenCount: 0n,
        }),
        idempotencyKey: "usage-missing-evidence",
      });
      expect(() =>
        repository.reportAgentTurnLeaseUsage("worker.test", missingEvidence)
      ).toThrow("requires structured source evidence");
      const first = repository.reportAgentTurnLeaseUsage("worker.test", firstRequest);
      expect(first).toMatchObject({
        attribution: {
          turnUid: "turn_agent",
          usageRevisionCount: 1,
          spaceUid: "spc_alpha",
          threadUid: "thr_main",
          participantUid: "prt_agent",
          dispatchUid: "dsp_one",
          executionLeaseUid: "exl_one",
          providerRef: "provider.test",
          modelRef: "model.test",
          cumulativeUsage: {
            promptTokenCount: 60n,
            completionTokenCount: 40n,
          },
          tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
          terminal: false,
        },
        stopRequired: false,
      });
      expect(first.attribution?.occurredAt).toEqual(ts());
      expect(first.attribution?.accountedAt).toEqual(ts());
      expect(first.attribution?.sourceEvidenceSha256).toEqual(
        new Uint8Array(32).fill(9),
      );
      const exactReplay = repository.reportAgentTurnLeaseUsage(
        "worker.test",
        firstRequest,
      );
      expect(canonicalProtoBytes(ReportUsageResponseSchema, exactReplay)).toEqual(
        canonicalProtoBytes(ReportUsageResponseSchema, first),
      );
      expect(() =>
        repository.reportAgentTurnLeaseUsage(
          "worker.test",
          usageReport(60n, 40n, "usage-zero-delta"),
        )
      ).toThrow("carries no usage delta");
      expect(() =>
        repository.reportAgentTurnLeaseUsage(
          "worker.test",
          usageReport(61n, 40n, "usage-one"),
        )
      ).toThrow("replay conflicts");
      expect(() =>
        repository.reportAgentTurnLeaseUsage(
          "worker.test",
          usageReport(50n, 60n, "usage-regressed"),
        )
      ).toThrow("cumulative usage regressed");
      const second = repository.reportAgentTurnLeaseUsage(
        "worker.test",
        usageReport(70n, 60n, "usage-two"),
      );
      expect(second).toMatchObject({
        attribution: {
          usageRevisionCount: 2,
          cumulativeUsage: {
            promptTokenCount: 70n,
            completionTokenCount: 60n,
          },
        },
        stopRequired: true,
      });

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const replayAfterRestart = repository.reportAgentTurnLeaseUsage(
        "worker.test",
        firstRequest,
      );
      expect(
        canonicalProtoBytes(ReportUsageResponseSchema, replayAfterRestart),
      ).toEqual(canonicalProtoBytes(ReportUsageResponseSchema, first));
      expect(() =>
        repository.reportAgentTurnLeaseUsage(
          "worker.test",
          usageReport(69n, 60n, "usage-after-reopen-regressed"),
        )
      ).toThrow("cumulative usage regressed");
      const finalCompletion = completion();
      finalCompletion.finalLeaseCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 70n,
        completionTokenCount: 60n,
      });
      const completed = repository.completeExecutionLease(finalCompletion);
      expect(completed.turn?.usage).toEqual(
        create(TurnUsageSchema, {
          promptTokenCount: 70n,
          completionTokenCount: 60n,
        }),
      );
      expect(
        canonicalProtoBytes(
          ReportUsageResponseSchema,
          repository.reportAgentTurnLeaseUsage("worker.test", firstRequest),
        ),
      ).toEqual(canonicalProtoBytes(ReportUsageResponseSchema, first));
      expect(() =>
        repository.reportAgentTurnLeaseUsage(
          "worker.test",
          usageReport(81n, 70n, "usage-after-terminal"),
        )
      ).toThrow("not CONSUMED");
      expect(repository.completeExecutionLease(finalCompletion).turn?.usage).toEqual(
        completed.turn?.usage,
      );
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("binds trusted Host pricing before effect and derives partition-invariant cost", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-pricing-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      usagePricingCatalog: pricingCatalog(),
    });
    const token = pricedUsageLease(120n);
    const firstRequest = usageReport(40n, 20n, "priced-usage-one");
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const first = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        firstRequest,
      );
      expect(first).toMatchObject({
        attribution: {
          cumulativeUsage: {
            promptTokenCount: 40n,
            completionTokenCount: 20n,
            cost: { currencyRef: "USD", amountMicros: 80n },
          },
          tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
          costSource: UsageAccountingSource.HOST_ESTIMATED,
        },
        stopRequired: false,
      });
      const second = repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(60n, 30n, "priced-usage-two"),
      );
      expect(second).toMatchObject({
        attribution: {
          cumulativeUsage: {
            promptTokenCount: 60n,
            completionTokenCount: 30n,
            cost: { currencyRef: "USD", amountMicros: 120n },
          },
          costSource: UsageAccountingSource.HOST_ESTIMATED,
        },
        stopRequired: true,
      });
      expect(repository.getUsageTotals({
        scope: create(UsageQueryScopeSchema, {
          subject: { case: "hostWide", value: true },
        }),
      })).toEqual(create(UsageTotalsSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 30n,
        cachedPromptTokenCount: 0n,
        estimatedPromptTokenCount: 0n,
        estimatedCompletionTokenCount: 0n,
        costs: [{
          currencyRef: "USD",
          amountMicros: 120n,
          estimatedAmountMicros: 120n,
        }],
        turnCount: 1n,
      }));

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(canonicalProtoBytes(
        ReportUsageResponseSchema,
        repository.reportAgentTurnLeaseUsage(token.workerRef, firstRequest),
      )).toEqual(canonicalProtoBytes(ReportUsageResponseSchema, first));
      const finalCompletion = completion();
      finalCompletion.finalLeaseCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 30n,
      });
      expect(repository.completeExecutionLease(finalCompletion).turn?.usage)
        .toMatchObject({
          cost: { currencyRef: "USD", amountMicros: 120n },
        });
      expect(repository.getUsageTotals({
        scope: create(UsageQueryScopeSchema, {
          subject: { case: "hostWide", value: true },
        }),
      }).costs).toEqual([{
        $typeName: "spaces.v1.CurrencyUsageTotal",
        currencyRef: "USD",
        amountMicros: 120n,
        estimatedAmountMicros: 120n,
      }]);
    } finally {
      repository.close();
    }
  });

test("reconciles authenticated terminal provider usage without rewriting terminal truth", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-provider-usage-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const evidenceSchemaSha256 = createHash("sha256")
      .update("spaces.test/provider-usage-evidence/v1")
      .digest();
    const validators = new ProviderUsageEvidenceValidatorRegistry([{
      validatorRef: "spaces.test.provider-usage.v1",
      evidenceSchemaSha256,
      validate({ evidence, observedAt }) {
        const facts = JSON.parse(new TextDecoder().decode(evidence)) as {
          prompt: string;
          completion: string;
          cost: string;
        };
        return {
          correctedCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: BigInt(facts.prompt),
            completionTokenCount: BigInt(facts.completion),
            cost: create(MonetaryAmountSchema, {
              currencyRef: "USD",
              amountMicros: BigInt(facts.cost),
            }),
          }),
          providerOccurredAt: observedAt,
        };
      },
    }]);
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      usagePricingCatalog: pricingCatalog(),
    });
    const token = pricedUsageLease(1_000n);
    const scope = create(UsageQueryScopeSchema, {
      subject: { case: "hostWide", value: true },
    });
    const requestFor = (
      prompt: bigint,
      completionCount: bigint,
      cost: bigint,
      idempotencyKey: string,
    ) => {
      const binding = repository.findAgentTurnProviderBinding(token.turnUid!)!;
      const base = repository.latestUsageAttribution(token.turnUid!)!;
      const evidence = new TextEncoder().encode(JSON.stringify({
        prompt: prompt.toString(),
        completion: completionCount.toString(),
        cost: cost.toString(),
      }));
      return create(RecordAgentTurnProviderUsageRequestSchema, {
        turnUid: token.turnUid!,
        providerTurnBindingSha256: createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
          .digest(),
        baseUsageRevisionCount: base.usageRevisionCount,
        correctedCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: prompt,
          completionTokenCount: completionCount,
          cost: create(MonetaryAmountSchema, {
            currencyRef: "USD",
            amountMicros: cost,
          }),
        }),
        providerOccurredAt: base.occurredAt!,
        validatorRef: "spaces.test.provider-usage.v1",
        evidenceSchemaSha256,
        evidenceSha256: createHash("sha256").update(evidence).digest(),
        evidence,
        idempotencyKey,
      });
    };
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(create(
        BindAgentSessionProviderRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          providerSessionRef: "foreign-thread-usage",
          providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
          idempotencyKey: "bind-provider-usage-session",
        },
      ));
      bindProviderTurn(repository, token, "foreign-turn-usage");
      repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(60n, 30n, "provider-usage-base"),
      );
      const finalCompletion = completion();
      finalCompletion.finalLeaseCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 30n,
      });
      repository.completeExecutionLease(finalCompletion);
      const terminalTurnBytes = canonicalProtoBytes(
        TurnSchema,
        repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === token.turnUid
        )!,
      );
      let service = new HostProviderUsageReconciliationService(
        repository,
        validators,
      );
      const downward = requestFor(50n, 25n, 100n, "provider-usage-down");
      const downwardResponse = service.recordAgentTurnProviderUsage(downward);
      expect(downwardResponse.attribution).toMatchObject({
        usageRevisionCount: 3,
        terminal: true,
        tokenSource: UsageAccountingSource.PROVIDER_RECONCILED,
        costSource: UsageAccountingSource.PROVIDER_RECONCILED,
      });
      expect(service.recordAgentTurnProviderUsage(downward)).toEqual(
        downwardResponse,
      );
      const changedReplay = clone(
        RecordAgentTurnProviderUsageRequestSchema,
        downward,
      );
      changedReplay.correctedCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 49n,
        completionTokenCount: 24n,
        cost: create(MonetaryAmountSchema, {
          currencyRef: "USD",
          amountMicros: 98n,
        }),
      });
      changedReplay.evidence = new TextEncoder().encode(JSON.stringify({
        prompt: "49",
        completion: "24",
        cost: "98",
      }));
      changedReplay.evidenceSha256 = createHash("sha256")
        .update(changedReplay.evidence)
        .digest();
      expect(() => service.recordAgentTurnProviderUsage(changedReplay))
        .toThrow("replay conflicts");
      expect(repository.getUsageTotals({ scope })).toMatchObject({
        promptTokenCount: 50n,
        completionTokenCount: 25n,
        costs: [{
          currencyRef: "USD",
          amountMicros: 100n,
          estimatedAmountMicros: 0n,
        }],
      });
      const stale = requestFor(70n, 35n, 140n, "provider-usage-stale");
      stale.baseUsageRevisionCount -= 1;
      expect(() => service.recordAgentTurnProviderUsage(stale))
        .toThrow("base revision is stale");
      const upward = requestFor(70n, 35n, 140n, "provider-usage-up");
      expect(service.recordAgentTurnProviderUsage(upward).attribution)
        .toMatchObject({
          usageRevisionCount: 4,
          cumulativeUsage: {
            promptTokenCount: 70n,
            completionTokenCount: 35n,
            cost: { currencyRef: "USD", amountMicros: 140n },
          },
        });
      expect(canonicalProtoBytes(
        TurnSchema,
        repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === token.turnUid
        )!,
      )).toEqual(terminalTurnBytes);
      repository.close();

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      service = new HostProviderUsageReconciliationService(
        repository,
        validators,
      );
      expect(repository.getUsageTotals({ scope })).toMatchObject({
        promptTokenCount: 70n,
        completionTokenCount: 35n,
        costs: [{
          currencyRef: "USD",
          amountMicros: 140n,
          estimatedAmountMicros: 0n,
        }],
      });
      expect(service.recordAgentTurnProviderUsage(upward).attribution)
        .toMatchObject({ usageRevisionCount: 4 });
      expect(repository.integrityCheck()).toBe("ok");
      const raw = new Database(path, { readonly: true, strict: true });
      try {
        const persisted = raw.query(
          `SELECT normalized_request FROM provider_usage_reconciliations
           ORDER BY revision_count`,
        ).all() as Array<{ normalized_request: Uint8Array }>;
        expect(persisted).toHaveLength(2);
        for (const row of persisted) {
          expect(fromBinary(
            RecordAgentTurnProviderUsageRequestSchema,
            row.normalized_request,
          ).evidence).toHaveLength(0);
        }
      } finally {
        raw.close(false);
      }
    } finally {
      repository.close();
    }
  });

test("prices cumulative usage before rounding each durable report delta", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-pricing-rounding-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const roundingCatalog = new HostUsagePricingCatalog({
      entries: [{
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        currencyRef: "USD",
        validFrom: ts(-1n),
        validBefore: ts(120n),
        uncachedPromptMicrosPerMillionTokens: 500_000n,
        cachedPromptMicrosPerMillionTokens: 500_000n,
        completionMicrosPerMillionTokens: 0n,
        policyRef: "pricing.rounding/v1",
        policyRevisionSha256: new Uint8Array(32).fill(8),
      }],
    });
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      usagePricingCatalog: roundingCatalog,
    });
    const token = pricedUsageLease(10n);
    const scope = create(UsageQueryScopeSchema, {
      subject: { case: "hostWide", value: true },
    });
    try {
      prepare(repository);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      expect(repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(1n, 0n, "rounding-one"),
      ).attribution?.cumulativeUsage?.cost?.amountMicros).toBe(1n);
      repository.close();

      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        usageReport(2n, 0n, "rounding-two"),
      ).attribution?.cumulativeUsage?.cost?.amountMicros).toBe(1n);
      expect(repository.getUsageTotals({ scope }).costs[0]?.amountMicros).toBe(1n);
      const finalCompletion = completion();
      finalCompletion.finalLeaseCumulativeUsage = create(TurnUsageSchema, {
        promptTokenCount: 2n,
        completionTokenCount: 0n,
      });
      expect(repository.completeExecutionLease(finalCompletion).turn?.usage?.cost)
        .toMatchObject({ currencyRef: "USD", amountMicros: 1n });
      expect(repository.getUsageTotals({ scope }).costs[0]).toMatchObject({
        amountMicros: 1n,
        estimatedAmountMicros: 1n,
      });
      repository.close();
      let downgraded = new Database(path, { strict: true });
      downgraded.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        PRAGMA user_version = 26;
      `);
      downgraded.close(false);
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.getUsageTotals({ scope }).costs[0]?.amountMicros).toBe(1n);
      repository.close();
      downgraded = new Database(path, { strict: true });
      downgraded.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        PRAGMA user_version = 25;
      `);
      downgraded.close(false);
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.getUsageTotals({ scope }).costs[0]?.amountMicros).toBe(1n);
    } finally {
      repository.close();
    }
  });

test("rejects an unpriced cost-capped lease before durable issuance", () => {
    const repository = open();
    try {
      prepare(repository);
      expect(() => repository.issueAgentTurnExecutionLease(
        pricedUsageLease(0n),
        session(),
        materializedContext(),
      )).toThrow("canonical positive monetary amount");
      const token = pricedUsageLease();
      expect(() => repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      )).toThrow("no trusted Host pricing catalog");
      expect(repository.findExecutionLease(token.executionLeaseUid)).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("fails priced report replay closed when its immutable basis is tampered", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-pricing-tamper-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      usagePricingCatalog: pricingCatalog(),
    });
    const token = pricedUsageLease();
    const request = usageReport(10n, 5n, "priced-tamper");
    prepare(repository);
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    repository.reportAgentTurnLeaseUsage(token.workerRef, request);
    repository.close();
    const database = new Database(path, { strict: true });
    database.query(
      `UPDATE execution_lease_pricing_bindings
       SET pricing_basis = X'00' WHERE execution_lease_uid = ?`,
    ).run(token.executionLeaseUid);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(() => repository.reportAgentTurnLeaseUsage(
        token.workerRef,
        request,
      )).toThrow("lost its immutable lease mirror");
      expect(() => repository.getUsageTotals({
        scope: create(UsageQueryScopeSchema, {
          subject: { case: "hostWide", value: true },
        }),
      })).toThrow("lost its immutable lease mirror");
      expect(repository.usageAccountingSequence()).toBe(1n);
    } finally {
      repository.close();
    }
  });

test("rejects a tampered pricing basis before lease consumption", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-pricing-consume-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      usagePricingCatalog: pricingCatalog(),
    });
    const token = lease();
    prepare(repository);
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.close();
    const database = new Database(path, { strict: true });
    database.query(
      `DELETE FROM execution_lease_pricing_bindings
       WHERE execution_lease_uid = ?`,
    ).run(token.executionLeaseUid);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(() => repository.consumeExecutionLease(consume(token)))
        .toThrow("lost its durable pricing binding");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      expect(repository.snapshot("spc_alpha").turns.find((turn) =>
        turn.turnUid === token.turnUid
      )?.status).toBe(TurnStatus.QUEUED);
    } finally {
      repository.close();
    }
  });
});
