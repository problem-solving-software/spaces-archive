import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnProgressSchema,
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  BindAgentSessionProviderRequestSchema,
  ContentPartSchema,
  Database,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ErrorSchema,
  ExecutionLeaseState,
  NOW,
  NativeHostWorkerRelay,
  ProviderTerminalEvidenceValidatorRegistry,
  RecordAgentTurnProviderTerminalRequestSchema,
  ReportAgentTurnProgressRequestSchema,
  TextPartSchema,
  TimestampSchema,
  TurnStatus,
  bindProviderTurn,
  canonicalProtoBytes,
  consume,
  create,
  directories,
  createHash,
  createNativeWorkerAbsenceReceipt,
  encodeNativeWorkerAbsenceProof,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  prepare,
  recoverySuccessor,
  session,
  tmpdir,
  toBinary,
  ts,
  validateNativeWorkerAbsenceProof,
  verifyProviderTerminalEvidence,
  type VerifiedNativeWorkerAbsence,
  type VerifiedRecoverySuccessorTeardown,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("journals exact native predecessor absence without consuming its recovery successor", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-native-absence-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const evidenceSchemaSha256 = createHash("sha256")
      .update("spaces.test/combined-provider-terminal/v1")
      .digest();
    const registry = new ProviderTerminalEvidenceValidatorRegistry([{
      validatorRef: "spaces.test.combined-provider-terminal.v1",
      evidenceSchemaSha256,
      validate({ binding, evidence }) {
        const value = JSON.parse(new TextDecoder().decode(evidence)) as {
          thread: string;
          turn: string;
          terminal: boolean;
        };
        if (
          value.thread !== binding.providerSessionRef ||
          value.turn !== binding.providerTurnRef ||
          value.terminal !== true
        ) {
          throw new Error("combined provider evidence correlation failed");
        }
        return {
          terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
          outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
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
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        providerSessionRef: "foreign-thread-absence",
        idempotencyKey: "bind-absence-session",
        providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
      }));
      bindProviderTurn(repository, token, "foreign-turn-absence");
      const prefix = create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "hel" }) },
      });
      repository.reportAgentTurnProgress(create(ReportAgentTurnProgressRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        progressSeq: 1n,
        progress: create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: {
              $typeName: "spaces.v1.TurnPartAdded",
              turnUid: token.turnUid!,
              partIndex: 0,
              part: prefix,
            },
          },
        }),
      }));
      const originalStartedAt = repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === token.turnUid,
      )?.startedAt;
      repository.disconnectResumableAgentTurnExecution(
        token.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "native absence recovery fixture",
          retryable: true,
        }),
      );
      const successor = recoverySuccessor(token);
      repository.issueCompatibleAgentTurnSuccessorLease(successor);
      expect(() => validateNativeWorkerAbsenceProof(
        generation,
        encodeNativeWorkerAbsenceProof(generation + 1n),
      )).toThrow("does not bind");
      const relay = new NativeHostWorkerRelay({
        workerStart() { return Uint8Array.of(1); },
        workerAdvance() { return Uint8Array.of(1); },
        workerInterrupt() { return Uint8Array.of(1); },
        workerFinish() { return new Uint8Array(); },
        workerAbort() { return new Uint8Array(); },
        workerProveAbsence(value) {
          return encodeNativeWorkerAbsenceProof(value);
        },
        workerRecoverySuccessorTeardown(value, digest) {
          const proof = new Uint8Array(40);
          new DataView(proof.buffer).setBigUint64(0, value, false);
          proof.set(digest, 8);
          return proof;
        },
      });

      const input = {
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        successorExecutionLeaseUid: successor.executionLeaseUid,
        absence: await relay.proveAbsence(generation),
        idempotencyKey: "native-absence-one",
      };
      const wrongGeneration = {
        ...input,
        absence: await relay.proveAbsence(generation + 1n),
      };
      expect(() => repository.recordRecoverySuccessorCleanupProof(
        successor.executionLeaseUid,
        "combined-proof-one",
      )).toThrow("lacks native absence");
      expect(() => repository.recordNativeWorkerAbsence(wrongGeneration))
        .toThrow("exact current recovery successor");
      expect(() => repository.recordNativeWorkerAbsence({
        ...input,
        absence: {
          workerGeneration: generation,
          nativeProof: encodeNativeWorkerAbsenceProof(generation),
        } as VerifiedNativeWorkerAbsence,
      })).toThrow("WORKER_ABSENCE_PROOF_UNTRUSTED");

      const receipt = repository.recordNativeWorkerAbsence(input);
      expect(receipt).toMatchObject({
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        workerGeneration: generation,
        successorExecutionLeaseUid: successor.executionLeaseUid,
      });
      expect(receipt.nativeProofSha256).toHaveLength(32);
      expect(receipt.requestSha256).toHaveLength(32);
      expect(receipt.receiptSha256).toHaveLength(32);
      const differentlyBound = createNativeWorkerAbsenceReceipt({
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        successorExecutionLeaseUid: "exl_different_successor",
        absence: {
          workerGeneration: generation,
          nativeProof: encodeNativeWorkerAbsenceProof(generation),
        },
        observedAt: receipt.observedAt,
        idempotencyKey: input.idempotencyKey,
      }, receipt.recordedAt);
      expect(differentlyBound.nativeProofSha256).toEqual(receipt.nativeProofSha256);
      expect(differentlyBound.receiptSha256).not.toEqual(receipt.receiptSha256);
      expect(repository.recordNativeWorkerAbsence(input)).toEqual(receipt);
      expect(() => repository.recordRecoverySuccessorCleanupProof(
        successor.executionLeaseUid,
        "combined-proof-one",
      )).toThrow("lacks provider terminal evidence");

      const binding = repository.findAgentTurnProviderBinding(token.turnUid!)!;
      const providerEvidence = new TextEncoder().encode(JSON.stringify({
        thread: binding.providerSessionRef,
        turn: binding.providerTurnRef,
        terminal: true,
      }));
      const providerRequest = create(RecordAgentTurnProviderTerminalRequestSchema, {
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        providerTurnBindingSha256: createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
          .digest(),
        terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
        outcome: AgentTurnProviderTerminalOutcome.CANCELLED,
        sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
        validatorRef: "spaces.test.combined-provider-terminal.v1",
        evidenceSchemaSha256,
        evidenceSha256: createHash("sha256").update(providerEvidence).digest(),
        evidence: providerEvidence,
        observedAt: ts(),
        idempotencyKey: "combined-provider-terminal-one",
      });
      repository.recordAgentTurnProviderTerminal(verifyProviderTerminalEvidence(
        providerRequest,
        binding,
        "harness.test",
        "provider.test",
        registry,
      ));
      const sequenceBeforeCombinedProof = repository.lastSequence("spc_alpha");
      const combined = repository.recordRecoverySuccessorCleanupProof(
        successor.executionLeaseUid,
        "combined-proof-one",
      );
      expect(combined).toMatchObject({
        predecessorExecutionLeaseUid: token.executionLeaseUid,
        workerGeneration: generation,
        successorExecutionLeaseUid: successor.executionLeaseUid,
        providerSessionRef: binding.providerSessionRef,
        providerTurnRef: binding.providerTurnRef,
        terminalOutcome: AgentTurnProviderTerminalOutcome.CANCELLED,
      });
      expect(combined.nativeAbsenceReceiptSha256).toEqual(receipt.receiptSha256);
      expect(combined.proofSha256).toHaveLength(32);
      expect(repository.recordRecoverySuccessorCleanupProof(
        successor.executionLeaseUid,
        "combined-proof-one",
      )).toEqual(combined);
      expect(() => repository.recordRecoverySuccessorCleanupProof(
        successor.executionLeaseUid,
        "combined-proof-changed",
      )).toThrow("conflicts");
      expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      expect(repository.findExecutionLeaseInterruption(successor.executionLeaseUid))
        .toBeUndefined();
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBeforeCombinedProof);
      expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === token.turnUid
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.findAgentSession(token.agentSessionUid!)?.state)
        .toBe(AgentSessionState.DISCONNECTED);
      const successorGeneration = repository.allocateExecutionLeaseWorkerGeneration(
        successor.executionLeaseUid,
      );
      const cancellationRequest = {
        successorExecutionLeaseUid: successor.executionLeaseUid,
        cleanupProofSha256: combined.proofSha256,
        requestingParticipantUid: "prt_owner",
        state: ExecutionLeaseState.REVOKED,
        reasonRef: "turn_cancelled",
        idempotencyKey: "recovery-successor-cancellation-one",
      };
      expect(() => repository.cancelRecoverySuccessorWithProof({
        ...cancellationRequest,
        cleanupProofSha256: new Uint8Array(32).fill(0xaa),
      })).toThrow("lacks its exact cleanup proof");
      expect(() => repository.cancelRecoverySuccessorWithProof({
        ...cancellationRequest,
        requestingParticipantUid: "prt_missing",
      })).toThrow("lost its running execution");
      expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      const cancellation = repository.cancelRecoverySuccessorWithProof(
        cancellationRequest,
      );
      expect(cancellation).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        replayed: false,
        committedSpaceLedgerSeq: sequenceBeforeCombinedProof + 1n,
        pendingWorkerGeneration: successorGeneration,
        pendingGenerationTeardownConfirmed: false,
      });
      expect(cancellation.envelope?.participantUid).toBe("prt_owner");
      expect(cancellation.turn.status).toBe(TurnStatus.CANCELLED);
      expect(cancellation.turn.parts).toEqual([prefix]);
      expect(cancellation.turn.startedAt).toEqual(originalStartedAt);
      expect(cancellation.turn.usage).toBeUndefined();
      expect(cancellation.agentSession.state).toBe(AgentSessionState.DISCONNECTED);
      expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findExecutionLeaseInterruption(successor.executionLeaseUid))
        .toBeUndefined();
      expect(() => repository.consumeExecutionLease(consume(successor)))
        .toThrow("not ISSUED");
      const pendingTeardown = repository.findRecoverySuccessorPendingGenerationTeardown(
        successor.executionLeaseUid,
      );
      expect(pendingTeardown).toEqual({
        successorExecutionLeaseUid: successor.executionLeaseUid,
        cancellationRequestSha256: expect.any(Uint8Array),
        workerGeneration: successorGeneration,
      });
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([pendingTeardown!]);
      expect(() => repository
        .confirmRecoverySuccessorPendingGenerationTeardown(
          successor.executionLeaseUid,
          {
            workerGeneration: successorGeneration,
            cancellationRequestSha256: pendingTeardown!.cancellationRequestSha256,
            nativeProof: new Uint8Array(40),
          } as VerifiedRecoverySuccessorTeardown,
        )).toThrow("UNTRUSTED");
      const changedTeardown = await relay.teardownRecoverySuccessor(
        successorGeneration + 1n,
        pendingTeardown!.cancellationRequestSha256,
      );
      expect(() => repository
        .confirmRecoverySuccessorPendingGenerationTeardown(
          successor.executionLeaseUid,
          changedTeardown,
        )).toThrow("binding mismatch");
      const teardown = repository
        .confirmRecoverySuccessorPendingGenerationTeardown(
          successor.executionLeaseUid,
          await relay.teardownRecoverySuccessor(
            successorGeneration,
            pendingTeardown!.cancellationRequestSha256,
          ),
        );
      expect(teardown).toMatchObject({
        successorExecutionLeaseUid: successor.executionLeaseUid,
        workerGeneration: successorGeneration,
        nativeProof: expect.any(Uint8Array),
      });
      expect(teardown.receiptSha256).toHaveLength(32);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);
      const replayedCancellation = repository.cancelRecoverySuccessorWithProof(
        cancellationRequest,
      );
      expect(replayedCancellation).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        replayed: true,
        committedSpaceLedgerSeq: cancellation.committedSpaceLedgerSeq,
        pendingWorkerGeneration: successorGeneration,
        pendingGenerationTeardownConfirmed: true,
      });
      expect(replayedCancellation.envelope).toBeUndefined();
      expect(repository.lastSequence("spc_alpha"))
        .toBe(cancellation.committedSpaceLedgerSeq);
      expect(() => repository.cancelRecoverySuccessorWithProof({
        ...cancellationRequest,
        requestingParticipantUid: "prt_agent",
      })).toThrow("conflicts");
      receipt.nativeProof[0] = 0xff;
      receipt.receiptSha256[0] = 0xff;
      receipt.observedAt.seconds = 0n;
      const isolated = repository.findNativeWorkerAbsenceReceipt(
        successor.executionLeaseUid,
      );
      expect(isolated?.nativeProof).toEqual(encodeNativeWorkerAbsenceProof(generation));
      expect(isolated?.receiptSha256[0]).not.toBe(0xff);
      expect(isolated?.observedAt.seconds).toBe(ts().seconds);

      const changed = { ...input, idempotencyKey: "native-absence-changed" };
      expect(() => repository.recordNativeWorkerAbsence(changed)).toThrow("conflicts");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW, {
        providerTerminalEvidenceValidators: registry,
      });
      expect(repository.findNativeWorkerAbsenceReceipt(successor.executionLeaseUid))
        .toMatchObject({
          predecessorExecutionLeaseUid: token.executionLeaseUid,
          workerGeneration: generation,
          successorExecutionLeaseUid: successor.executionLeaseUid,
        });
      expect(repository.findRecoverySuccessorCleanupProof(successor.executionLeaseUid))
        .toEqual(combined);
      expect(repository.findRecoverySuccessorPendingGenerationTeardown(
        successor.executionLeaseUid,
      )).toEqual(teardown);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);
      expect(repository.cancelRecoverySuccessorWithProof(cancellationRequest))
        .toMatchObject({
          replayed: true,
          committedSpaceLedgerSeq: cancellation.committedSpaceLedgerSeq,
          pendingGenerationTeardownConfirmed: true,
        });
      repository.close();
      const originalDatabase = new Database(path, { strict: true });
      const original = originalDatabase.query(
        `SELECT request_sha256, teardown_native_proof, teardown_observed_at,
                teardown_confirmed_at, teardown_receipt_sha256
         FROM recovery_successor_cancellations
         WHERE successor_execution_lease_uid = ?`,
      ).get(successor.executionLeaseUid) as {
        request_sha256: Uint8Array;
        teardown_native_proof: Uint8Array;
        teardown_observed_at: Uint8Array;
        teardown_confirmed_at: Uint8Array;
        teardown_receipt_sha256: Uint8Array;
      };
      originalDatabase.close();
      const corruptions = [
        {
          column: "teardown_confirmed_at",
          value: null,
          message: "confirmation is partial",
        },
        {
          column: "teardown_native_proof",
          value: (() => {
            const proof = Uint8Array.from(original.teardown_native_proof);
            new DataView(proof.buffer).setBigUint64(
              0,
              successorGeneration + 1n,
              false,
            );
            return proof;
          })(),
          message: "proof is invalid",
        },
        {
          column: "request_sha256",
          value: new Uint8Array(32),
          message: "proof is invalid",
        },
        {
          column: "teardown_observed_at",
          value: toBinary(TimestampSchema, create(TimestampSchema, {
            seconds: teardown.confirmedAt!.seconds + 1n,
          })),
          message: "predates observation",
        },
      ] as const;
      for (const corruption of corruptions) {
        const database = new Database(path, { strict: true });
        database.query(
          `UPDATE recovery_successor_cancellations
           SET ${corruption.column} = ?
           WHERE successor_execution_lease_uid = ?`,
        ).run(corruption.value, successor.executionLeaseUid);
        database.close();
        repository = new DurableSpaceLedgerRepository(path, () => NOW, {
          providerTerminalEvidenceValidators: registry,
        });
        expect(() => repository.findRecoverySuccessorPendingGenerationTeardown(
          successor.executionLeaseUid,
        )).toThrow(corruption.message);
        repository.close();
        const restore = new Database(path, { strict: true });
        restore.query(
          `UPDATE recovery_successor_cancellations
           SET request_sha256 = ?, teardown_native_proof = ?,
               teardown_observed_at = ?, teardown_confirmed_at = ?,
               teardown_receipt_sha256 = ?
           WHERE successor_execution_lease_uid = ?`,
        ).run(
          original.request_sha256,
          original.teardown_native_proof,
          original.teardown_observed_at,
          original.teardown_confirmed_at,
          original.teardown_receipt_sha256,
          successor.executionLeaseUid,
        );
        restore.close();
      }
      repository = new DurableSpaceLedgerRepository(path, () => NOW, {
        providerTerminalEvidenceValidators: registry,
      });
      expect(repository.findRecoverySuccessorPendingGenerationTeardown(
        successor.executionLeaseUid,
      )).toEqual(teardown);
    } finally {
      repository.close();
    }
  });
});
