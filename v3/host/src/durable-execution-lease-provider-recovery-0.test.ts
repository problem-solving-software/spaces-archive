import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ContentPartSchema,
  Database,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ErrorSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  NOW,
  ProviderTerminalEvidenceValidatorRegistry,
  RecordAgentTurnProviderTerminalRequestSchema,
  ReportAgentTurnProgressRequestSchema,
  TextPartSchema,
  TurnStatus,
  bindProviderTurn,
  canonicalProtoBytes,
  clone,
  completion,
  consume,
  create,
  directories,
  createHash,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  open,
  prepare,
  pricingCatalog,
  recoverySuccessor,
  session,
  tmpdir,
  ts,
  verifyProviderTerminalEvidence,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("resumes a bound running Turn through an exact-compatible successor without duplicate facts", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-priced-successor-"));
    directories.push(directory);
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "host.sqlite3"),
      () => NOW,
      { usagePricingCatalog: pricingCatalog() },
    );
    try {
      prepare(repository);
      const predecessor = lease();
      predecessor.authority!.resources!.maximumTokenCount = 100n;
      predecessor.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          predecessor.authority!,
        ))
        .digest();
      repository.issueAgentTurnExecutionLease(
        predecessor,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume(predecessor));
      repository.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: predecessor.executionLeaseUid,
        providerSessionRef: "foreign-thread-resume",
        idempotencyKey: "bind-resume",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      }));
      bindProviderTurn(repository, predecessor, "foreign-turn-resume");
      const prefix = create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "hel" }) },
      });
      repository.reportAgentTurnProgress(create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: predecessor.executionLeaseUid,
        progressSeq: 1n,
        progress: create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: {
              $typeName: "spaces.v1.TurnPartAdded",
              turnUid: "turn_agent",
              partIndex: 0,
              part: prefix,
            },
          },
        }),
      }));
      repository.disconnectResumableAgentTurnExecution(
        predecessor.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "worker exited after progress",
          retryable: true,
        }),
      );
      expect(repository.lastSequence("spc_alpha")).toBe(4n);

      const successor = recoverySuccessor(predecessor);
      expect(() => repository.issueCompatibleAgentTurnSuccessorLease(recoverySuccessor(
        predecessor,
        {
          executionLeaseUid: "exl_future",
          nonce: new Uint8Array(32).fill(4),
          issuedAt: ts(1n),
        },
      ))).toThrow("issuance cannot be in the future");
      expect(() => repository.issueCompatibleAgentTurnSuccessorLease(recoverySuccessor(
        predecessor,
        {
          executionLeaseUid: "exl_conflict",
          nonce: new Uint8Array(32).fill(3),
          workerRef: "worker.changed",
        },
      ))).toThrow("changed signed authority or subject");
      expect(() => repository.issueNarrowedAgentTurnSuccessorLease(successor))
        .toThrow("did not narrow usage authority");
      const unboundNarrowed = clone(ExecutionLeaseSchema, successor);
      unboundNarrowed.executionLeaseUid = "exl_unbound_narrowed";
      unboundNarrowed.nonce = new Uint8Array(32).fill(5);
      unboundNarrowed.authority!.resources!.maximumTokenCount = 50n;
      unboundNarrowed.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          unboundNarrowed.authority!,
        ))
        .digest();
      expect(() =>
        repository.issueNarrowedAgentTurnSuccessorLease(unboundNarrowed)
      ).toThrow("requires a live usage binding");
      expect(repository.issueCompatibleAgentTurnSuccessorLease(successor)).toEqual(successor);
      expect(repository.issueCompatibleAgentTurnSuccessorLease(successor)).toEqual(successor);

      const consumed = repository.consumeExecutionLease(consume(successor));
      expect(consumed.acknowledgedProgressSeq).toBe(1n);
      expect(consumed.agentSession).toMatchObject({
        state: AgentSessionState.RUNNING,
        providerSessionRef: "foreign-thread-resume",
      });
      expect(consumed.providerTurnBinding).toMatchObject({
        providerTurnRef: "foreign-turn-resume",
        establishingExecutionLeaseUid: predecessor.executionLeaseUid,
      });
      expect(consumed.acknowledgedTurn?.parts).toEqual([prefix]);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
      expect(() => repository.consumeExecutionLease(consume(predecessor))).toThrow("not ISSUED");

      repository.reportAgentTurnProgress(create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: successor.executionLeaseUid,
        progressSeq: 2n,
        progress: create(AgentTurnProgressSchema, {
          progress: {
            case: "partDelta",
            value: {
              $typeName: "spaces.v1.TurnPartDelta",
              turnUid: "turn_agent",
              partIndex: 0,
              appendText: "lo",
            },
          },
        }),
      }));
      const request = completion("hello");
      request.executionLeaseUid = successor.executionLeaseUid;
      request.idempotencyKey = "completion-two";
      request.finalProgressSeq = 2n;
      const completed = repository.completeExecutionLease(request);
      expect(completed.turn?.parts[0]?.part.value).toMatchObject({ text: "hello" });
      expect(completed.agentSession).toMatchObject({
        state: AgentSessionState.READY,
        providerSessionRef: "foreign-thread-resume",
      });
      expect(repository.lastSequence("spc_alpha")).toBe(6n);
    } finally {
      repository.close();
    }
  });

test("binds a provider once and durably acknowledges ordered progress and completion replay", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(consume(token));
      const attentionBeforeProviderBinding = repository.attentionSequence();
      const runningStateChangedAt =
        repository.listAgentSessionAttentionSources("spc_alpha")[0]
          ?.stateChangedAt;
      expect(runningStateChangedAt).toBeDefined();
      const binding = create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerSessionRef: "foreign-thread-test-only",
        idempotencyKey: "bind-one",
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      });
      const bound = repository.bindAgentSessionProvider(binding);
      expect(bound.agentSession?.providerSessionRef).toBe("foreign-thread-test-only");
      expect(repository.attentionSequence())
        .toBe(attentionBeforeProviderBinding + 1n);
      expect(
        repository.listAgentSessionAttentionSources("spc_alpha")[0]
          ?.stateChangedAt,
      ).toEqual(runningStateChangedAt);
      expect(repository.bindAgentSessionProvider(binding)).toEqual(bound);
      expect(repository.attentionSequence())
        .toBe(attentionBeforeProviderBinding + 1n);
      const conflictingBinding = clone(BindAgentSessionProviderRequestSchema, binding);
      conflictingBinding.providerSessionRef = "foreign-thread-other";
      expect(() => repository.bindAgentSessionProvider(conflictingBinding)).toThrow("conflicts");
      const turnBindingRequest = create(BindAgentTurnProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerTurnRef: "foreign-turn-test-only",
        idempotencyKey: "bind-turn-one",
      });
      const turnBinding = repository.bindAgentTurnProvider(turnBindingRequest);
      expect(turnBinding.binding).toMatchObject({
        turnUid: token.turnUid,
        agentSessionUid: token.agentSessionUid,
        providerSessionRef: "foreign-thread-test-only",
        providerTurnRef: "foreign-turn-test-only",
        establishingExecutionLeaseUid: token.executionLeaseUid,
      });
      expect(repository.bindAgentTurnProvider(turnBindingRequest)).toEqual(turnBinding);
      expect(repository.findAgentTurnProviderBinding(token.turnUid!))
        .toEqual(turnBinding.binding);
      const conflictingTurnBinding = clone(
        BindAgentTurnProviderRequestSchema,
        turnBindingRequest,
      );
      conflictingTurnBinding.providerTurnRef = "foreign-turn-other";
      expect(() => repository.bindAgentTurnProvider(conflictingTurnBinding)).toThrow("conflicts");

      const heartbeat = create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        progressSeq: 1n,
        progress: create(AgentTurnProgressSchema, {
          progress: { case: "heartbeat", value: create(AgentTurnHeartbeatSchema) },
        }),
      });
      const heartbeatAck = repository.reportAgentTurnProgress(heartbeat);
      expect(heartbeatAck.acknowledgedProgressSeq).toBe(1n);
      expect(heartbeatAck.committedSpaceLedgerSeq).toBeUndefined();
      expect(repository.reportAgentTurnProgress(heartbeat)).toEqual(heartbeatAck);
      const changedHeartbeat = clone(ReportAgentTurnProgressRequestSchema, heartbeat);
      changedHeartbeat.progress!.providerEventRef = "provider-event-other";
      expect(() => repository.reportAgentTurnProgress(changedHeartbeat)).toThrow("conflicts");
      const gap = clone(ReportAgentTurnProgressRequestSchema, heartbeat);
      gap.progressSeq = 3n;
      expect(() => repository.reportAgentTurnProgress(gap)).toThrow("next current report");

      const part = create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "done" }) },
      });
      const partReport = create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        progressSeq: 2n,
        progress: create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: { $typeName: "spaces.v1.TurnPartAdded", turnUid: "turn_agent", partIndex: 0, part },
          },
        }),
      });
      const partAck = repository.reportAgentTurnProgress(partReport);
      expect(partAck.committedSpaceLedgerSeq).toBe(4n);

      const request = completion();
      request.finalProgressSeq = 2n;
      const attentionBeforeCompletion = repository.attentionSequence();
      const completed = repository.completeExecutionLease(request);
      expect(completed.turn?.parts).toEqual([part]);
      expect(completed.agentSession?.state).toBe(AgentSessionState.READY);
      expect(completed.agentSession?.providerSessionRef).toBe("foreign-thread-test-only");
      expect(completed.committedSpaceLedgerSeq).toBe(5n);
      expect(repository.attentionSequence()).toBe(attentionBeforeCompletion + 1n);
      expect(repository.completeExecutionLease(request)).toEqual(completed);
      expect(repository.attentionSequence()).toBe(attentionBeforeCompletion + 1n);
      expect(repository.lastSequence("spc_alpha")).toBe(5n);
      const conflictingCompletion = clone(CompleteExecutionLeaseRequestSchema, request);
      conflictingCompletion.idempotencyKey = "completion-other";
      expect(() => repository.completeExecutionLease(conflictingCompletion)).toThrow("replay conflicts");
    } finally {
      repository.close();
    }
  });

test("migrates and audits durable AgentSession Attention transition state", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-attention-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    const agentSession = session();
    repository.issueAgentTurnExecutionLease(
      token,
      agentSession,
      materializedContext(),
    );
    repository.close();

    const legacy = new Database(path, { strict: true });
    legacy.exec(`
      DROP TABLE agent_session_attention_states;
      PRAGMA user_version = 65;
    `);
    legacy.close(false);

    const migrated = new DurableSpaceLedgerRepository(path, () => NOW);
    expect(migrated.listAgentSessionAttentionSources("spc_alpha")).toEqual([{
      agentSession,
      stateChangedAt: agentSession.updatedAt!,
    }]);
    migrated.close();

    const tampered = new Database(path, { strict: true });
    tampered.query(
      `UPDATE agent_session_attention_states
       SET state = ? WHERE agent_session_uid = ?`,
    ).run(AgentSessionState.DISCONNECTED, agentSession.agentSessionUid);
    tampered.close(false);
    expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
      .toThrow("stored AgentSession Attention state is inconsistent");
  });

test("fails provider-binding replay closed when durable journal mirrors are tampered", () => {
    for (const [name, mutate, replayTurn] of [
      [
        "session-state-ref",
        (database: Database) => database.query(
          `UPDATE agent_session_provider_bindings
           SET provider_state_ref = 'spaces.test.provider-state.changed.v1'`,
        ).run(),
        false,
      ],
      [
        "session-request-digest",
        (database: Database) => database.query(
          "UPDATE agent_session_provider_bindings SET request_sha256 = zeroblob(32)",
        ).run(),
        false,
      ],
      [
        "session-response",
        (database: Database) => database.query(
          "UPDATE agent_session_provider_bindings SET response = X'00'",
        ).run(),
        false,
      ],
      [
        "turn-state-ref",
        (database: Database) => database.query(
          `UPDATE agent_turn_provider_bindings
           SET provider_state_ref = 'spaces.test.provider-state.changed.v1'`,
        ).run(),
        true,
      ],
    ] as const) {
      const directory = mkdtempSync(
        join(tmpdir(), `spaceskit-provider-binding-${name}-`),
      );
      directories.push(directory);
      const path = join(directory, "host.sqlite3");
      let repository = new DurableSpaceLedgerRepository(path, () => NOW);
      const token = lease();
      const sessionRequest = create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerSessionRef: "foreign-thread-persistent",
        idempotencyKey: "bind-persistent-session",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      });
      const turnRequest = create(BindAgentTurnProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerTurnRef: "foreign-turn-persistent",
        idempotencyKey: "bind-persistent-turn",
      });
      prepare(repository);
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(sessionRequest);
      repository.bindAgentTurnProvider(turnRequest);
      repository.close();
      const database = new Database(path);
      mutate(database);
      database.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      try {
        if (replayTurn) {
          expect(() => repository.bindAgentTurnProvider(turnRequest))
            .toThrow("stored Agent Turn provider binding is inconsistent");
        } else {
          expect(() => repository.bindAgentSessionProvider(sessionRequest)).toThrow();
        }
      } finally {
        repository.close();
      }
    }
  });

test("journals and revalidates exact provider-terminal evidence across restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-provider-terminal-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const evidenceSchemaSha256 = createHash("sha256")
      .update("spaces.test/provider-terminal-evidence/v1")
      .digest();
    const registry = new ProviderTerminalEvidenceValidatorRegistry([{
      validatorRef: "spaces.test.provider-terminal.v1",
      evidenceSchemaSha256,
      validate({ binding, evidence }) {
        const value = JSON.parse(new TextDecoder().decode(evidence)) as {
          thread: string;
          turn: string;
          status: string;
        };
        if (
          value.thread !== binding.providerSessionRef ||
          value.turn !== binding.providerTurnRef ||
          value.status !== "completed"
        ) {
          throw new Error("test provider evidence correlation failed");
        }
        return {
          terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
          outcome: AgentTurnProviderTerminalOutcome.COMPLETED,
          sessionDisposition:
            AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
        };
      },
    }]);
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      providerTerminalEvidenceValidators: registry,
    });
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerSessionRef: "foreign-thread-terminal",
        idempotencyKey: "bind-terminal-session",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      }));
      bindProviderTurn(repository, token, "foreign-turn-terminal");
      repository.disconnectResumableAgentTurnExecution(
        token.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "provider cleanup recovery fixture",
          retryable: true,
        }),
      );
      const successor = recoverySuccessor(token);
      repository.issueCompatibleAgentTurnSuccessorLease(successor);
      const binding = repository.findAgentTurnProviderBinding(token.turnUid!)!;
      const evidence = new TextEncoder().encode(JSON.stringify({
        thread: binding.providerSessionRef,
        turn: binding.providerTurnRef,
        status: "completed",
      }));
      const request = create(RecordAgentTurnProviderTerminalRequestSchema, {
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        providerTurnBindingSha256: createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
          .digest(),
        terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
        outcome: AgentTurnProviderTerminalOutcome.COMPLETED,
        sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
        validatorRef: "spaces.test.provider-terminal.v1",
        evidenceSchemaSha256,
        evidenceSha256: createHash("sha256").update(evidence).digest(),
        evidence,
        observedAt: ts(),
        idempotencyKey: "provider-terminal-one",
      });
      const corruptedEvidence = clone(RecordAgentTurnProviderTerminalRequestSchema, request);
      corruptedEvidence.evidenceSha256 = new Uint8Array(32).fill(0xaa);
      expect(() => verifyProviderTerminalEvidence(
        corruptedEvidence,
        binding,
        "harness.test",
        "provider.test",
        registry,
      )).toThrow("digest is invalid");
      const unknownValidator = clone(RecordAgentTurnProviderTerminalRequestSchema, request);
      unknownValidator.validatorRef = "spaces.test.provider-terminal.unknown";
      expect(() => verifyProviderTerminalEvidence(
        unknownValidator,
        binding,
        "harness.test",
        "provider.test",
        registry,
      )).toThrow("validator is unavailable");
      expect(() => repository.recordAgentTurnProviderTerminal(
        verifyProviderTerminalEvidence(
          request,
          binding,
          "harness.test",
          "provider.other",
          registry,
        ),
      )).toThrow("does not own the bound AgentSession");
      const verified = verifyProviderTerminalEvidence(
        request,
        binding,
        "harness.test",
        "provider.test",
        registry,
      );
      const response = repository.recordAgentTurnProviderTerminal(verified);
      expect(response.receipt).toMatchObject({
        outcome: AgentTurnProviderTerminalOutcome.COMPLETED,
        sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
        predecessorExecutionLeaseUid: token.executionLeaseUid,
      });
      expect(repository.recordAgentTurnProviderTerminal(verified)).toEqual(response);
      expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === token.turnUid
      )?.status).toBe(TurnStatus.RUNNING);

      const changed = clone(RecordAgentTurnProviderTerminalRequestSchema, request);
      changed.idempotencyKey = "provider-terminal-changed";
      expect(() => repository.recordAgentTurnProviderTerminal(
        verifyProviderTerminalEvidence(
          changed,
          binding,
          "harness.test",
          "provider.test",
          registry,
        ),
      )).toThrow("conflicts");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW, {
        providerTerminalEvidenceValidators: registry,
      });
      expect(repository.findAgentTurnProviderTerminalReceipt(token.turnUid!))
        .toEqual(response.receipt);
      expect(repository.findAgentTurnProviderTerminalResponse(
        token.turnUid!,
        token.executionLeaseUid,
        request.idempotencyKey,
      )).toEqual(response);
      expect(() => repository.findAgentTurnProviderTerminalResponse(
        token.turnUid!,
        token.executionLeaseUid,
        "provider-terminal-changed",
      )).toThrow("replay conflicts");
    } finally {
      repository.close();
    }
  });
});
