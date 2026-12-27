import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import {
  AskState,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableAskAlreadyResolvedError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
import {
  BUDGET_UID,
  NOW,
  dispatchAdmission,
  executionFor,
  path,
  prepareCapInvalidatedLease,
  prepareWaitingAgentTurnAsk,
  seed,
  teardownProof,
  timestamp,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("proves allocated predecessor teardown before replacement across restart", async () => {
    const databasePath = path();
    const prepared = prepareCapInvalidatedLease(databasePath, true);
    const predecessorUid = prepared.execution.lease.executionLeaseUid;
    const generation = prepared.value.findExecutionLeaseWorkerGeneration(
      predecessorUid,
    );
    expect(generation).toBe(1n);
    try {
      expect(() =>
        prepared.value.issueNarrowedAgentTurnReplacementLease(
          prepared.replacement,
        )
      ).toThrow("predecessor is not quiescent");
      const request =
        prepared.value.beginBudgetPreconsumeGenerationTeardown(
          predecessorUid,
          "budget-replacement-generation-teardown",
        );
      expect(request.workerGeneration).toBe(1n);
      expect(request.requestSha256).toHaveLength(32);
      expect(
        prepared.value.beginBudgetPreconsumeGenerationTeardown(
          predecessorUid,
          "budget-replacement-generation-teardown",
        ),
      ).toEqual(request);
      expect(
        prepared.value.listPendingBudgetPreconsumeGenerationTeardowns(),
      ).toEqual([request]);
    } finally {
      prepared.value.close();
    }
    const reopened = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    );
    try {
      const request = reopened.beginBudgetPreconsumeGenerationTeardown(
        predecessorUid,
        "budget-replacement-generation-teardown",
      );
      expect(() =>
        reopened.issueNarrowedAgentTurnReplacementLease(
          prepared.replacement,
        )
      ).toThrow("predecessor is not quiescent");
      expect(() =>
        reopened.confirmBudgetPreconsumeGenerationTeardown(
          predecessorUid,
          {
            workerGeneration: generation!,
            teardownRequestSha256: request.requestSha256,
            nativeProof: teardownProof(generation!, request.requestSha256),
          } as never,
        )
      ).toThrow("UNTRUSTED");
      const relay = new NativeHostWorkerRelay({
        workerStart() {
          return Uint8Array.of(1);
        },
        workerAdvance() {
          return Uint8Array.of(1);
        },
        workerInterrupt() {
          return Uint8Array.of(1);
        },
        workerFinish() {
          return new Uint8Array();
        },
        workerAbort() {
          return new Uint8Array();
        },
        workerRecoverySuccessorTeardown(value, digest) {
          return teardownProof(value, digest);
        },
      });
      const proof = await relay.teardownGeneration(
        generation!,
        request.requestSha256,
      );
      const receipt = reopened.confirmBudgetPreconsumeGenerationTeardown(
        predecessorUid,
        proof,
      );
      expect(receipt.workerGeneration).toBe(1n);
      expect(receipt.teardownRequestSha256).toEqual(request.requestSha256);
      expect(
        reopened.confirmBudgetPreconsumeGenerationTeardown(
          predecessorUid,
          proof,
        ),
      ).toEqual(receipt);
      expect(
        reopened.listPendingBudgetPreconsumeGenerationTeardowns(),
      ).toEqual([]);
      const sequenceBefore = reopened.lastSequence("spc_alpha");
      expect(
        reopened.issueNarrowedAgentTurnReplacementLease(
          prepared.replacement,
        ),
      ).toEqual(prepared.replacement);
      expect(reopened.lastSequence("spc_alpha")).toBe(sequenceBefore);
    } finally {
      reopened.close();
    }
    const replay = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    );
    try {
      expect(
        replay.issueNarrowedAgentTurnReplacementLease(
          prepared.replacement,
        ),
      ).toEqual(prepared.replacement);
      const sequenceBefore = replay.lastSequence("spc_alpha");
      replay.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: prepared.replacement.executionLeaseUid,
        workerRef: prepared.replacement.workerRef,
        nonce: prepared.replacement.nonce,
        hostSignature: prepared.replacement.hostSignature,
      }));
      expect(replay.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
    } finally {
      replay.close();
    }
    const tampered = new Database(databasePath);
    tampered.exec(`
      DROP TRIGGER budget_preconsume_generation_teardown_receipt_delete;
      DELETE FROM budget_preconsume_generation_teardown_receipts;
    `);
    tampered.close(false);
    expect(() => new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    )).toThrow("predecessor is not quiescent");
  });

test("supersedes a consumed lease nonterminally and resumes only after cleanup", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(6),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      seed(value);
      value.createBudget(
        BUDGET_UID,
        create(CreateBudgetRequestSchema, {
          budget: tokenDraft(100n),
          idempotencyKey: "consume-wins-budget",
        }),
        "prn_owner",
      );
      const admitted = dispatchAdmission(
        "dsp_consume_wins",
        "trn_input_consume_wins",
        "trn_target_consume_wins",
        "cost-admission",
      );
      value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        admitted.append,
        admitted.response,
        admitted.idempotency,
        {
          askUid: "ask_00000000000070008000000000000014",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      const execution = executionFor(
        "dsp_consume_wins",
        "trn_input_consume_wins",
        "trn_target_consume_wins",
      );
      execution.lease.authority!.resources!.maximumTokenCount = 80n;
      execution.lease.authority!.resources!.maximumCost = undefined;
      execution.lease.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          execution.lease.authority!,
        ))
        .digest();
      execution.session.providerSessionPersistence =
        AgentProviderSessionPersistence.PERSISTENT;
      execution.session.providerStateRef =
        "spaces.test.consume-supersession-state.v1";
      value.issueAgentTurnExecutionLease(
        execution.lease,
        execution.session,
        execution.context,
      );
      const workerGeneration =
        value.allocateExecutionLeaseWorkerGeneration(
          execution.lease.executionLeaseUid,
        );
      value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          workerRef: execution.lease.workerRef,
          nonce: execution.lease.nonce,
          hostSignature: execution.lease.hostSignature,
        }),
      );
      value.bindAgentSessionProvider(
        create(BindAgentSessionProviderRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          providerSessionRef: "provider-session-consume-supersession",
          providerSessionPersistence:
            AgentProviderSessionPersistence.PERSISTENT,
          idempotencyKey: "bind-consume-supersession-session",
        }),
      );
      value.bindAgentTurnProvider(
        create(BindAgentTurnProviderRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          providerTurnRef: "provider-turn-consume-supersession",
          idempotencyKey: "bind-consume-supersession-turn",
        }),
      );
      value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        create(ReportUsageRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          leaseCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: 30n,
          }),
          sourceEvidenceSha256: new Uint8Array(32).fill(21),
          idempotencyKey: "consume-supersession-usage-30",
        }),
      );
      const waitingAsk = prepareWaitingAgentTurnAsk(
        value,
        execution.lease,
        workerGeneration,
        "ask_budget_consumed_cutoff",
        "budget-consumed-cutoff",
      );
      const sequenceAtCutoff = value.lastSequence("spc_alpha");
      const attentionAtCutoff = value.attentionSequence();
      const observedCommits: Array<{
        readonly spaceUid: string;
        readonly firstSequence: bigint;
        readonly lastSequence: bigint;
      }> = [];
      const observedAttention: bigint[] = [];
      value.observeCommits((commit) => observedCommits.push(commit));
      value.observeAttentionChanges((sequence) =>
        observedAttention.push(sequence)
      );
      const forceAt = timestamp(new Date(NOW.getTime() + 5_000));
      const update = create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: tokenDraft(50n),
        expectedRevisionCount: 1,
        idempotencyKey: "consume-wins-update",
      });
      const updated = value.updateBudget(
        update,
        "prn_owner",
        {
          consumedLeaseSupersessions: [{
            executionLeaseUid: execution.lease.executionLeaseUid,
            workerGeneration,
            forceAt,
          }],
        },
      );
      expect(updated.budget?.budget?.revisionCount).toBe(2);
      const sequenceAfterCutoff = sequenceAtCutoff + 1n;
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);
      expect(value.attentionSequence()).toBe(attentionAtCutoff + 1n);
      expect(observedCommits).toEqual([{
        spaceUid: "spc_alpha",
        firstSequence: sequenceAfterCutoff,
        lastSequence: sequenceAfterCutoff,
      }]);
      expect(observedAttention).toEqual([attentionAtCutoff + 1n]);
      expect(value.snapshot("spc_alpha").asks.find(({ askUid }) =>
        askUid === waitingAsk.askUid
      )).toMatchObject({
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "agent_detached" },
          },
        },
      });
      expect(
        value.findAgentSession(execution.session.agentSessionUid)?.state,
      ).toBe(AgentSessionState.RUNNING);
      expect(value.findExecutionLease(execution.lease.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(20n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount,
      ).toBe(30n);
      const supersession = value.findBudgetConsumedLeaseSupersession(
        execution.lease.executionLeaseUid,
      );
      expect(supersession).toMatchObject({
        budgetUid: BUDGET_UID,
        revisionCount: 2,
        workerGeneration,
      });
      expect(supersession?.interruption.reasonRef)
        .toBe("budget_cap_decreased");
      expect(supersession?.interruption.forceAt).toEqual(forceAt);
      expect(
        value.findExecutionLeaseInterruption(
          execution.lease.executionLeaseUid,
        )?.retiredAgentTurnAskUid,
      ).toBe(waitingAsk.askUid);
      expect(
        value.updateBudget(update, "prn_owner", {
          consumedLeaseSupersessions: [{
            executionLeaseUid: execution.lease.executionLeaseUid,
            workerGeneration,
            forceAt,
          }],
        }),
      ).toEqual(updated);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);
      expect(value.attentionSequence()).toBe(attentionAtCutoff + 1n);
      expect(observedCommits).toHaveLength(1);
      expect(observedAttention).toHaveLength(1);
      expect(() => value.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: waitingAsk.askUid,
          executionLeaseUid: execution.lease.executionLeaseUid,
          deliverySha256: waitingAsk.deliverySha256,
          idempotencyKey: "late-budget-cutoff-ask-ack",
        }),
        workerGeneration,
      )).toThrow("Ask is already resolved");
      expect(() => value.prepareAgentTurnAskAnswer(
        waitingAsk.answerRequest,
        waitingAsk.actor,
      )).toThrow(DurableAskAlreadyResolvedError);
      expect(value.listPendingBudgetConsumedLeaseSupersessions()).toHaveLength(
        1,
      );
      expect(
        value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === execution.lease.turnUid
        )?.status,
      ).toBe(TurnStatus.RUNNING);
      const settlement = create(ReportUsageRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 35n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(22),
        settlementAfterRevocation: true,
        idempotencyKey: "consume-supersession-settlement-35",
      });
      const settlementBinding = {
        workerGeneration,
        interruptionSha256: supersession!.interruptionSha256,
      };
      const acceptedSettlement = value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        settlement,
        settlementBinding,
      );
      expect(acceptedSettlement).toMatchObject({
        attribution: {
          cumulativeUsage: { promptTokenCount: 35n },
          terminal: false,
        },
        stopRequired: true,
      });
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount,
      ).toBe(35n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(15n);
      value.close();
      const forcedDatabasePath = `${databasePath}.forced`;
      const tamperedDatabasePath = `${databasePath}.tampered-retired-ask`;
      const snapshotDatabase = new Database(databasePath);
      snapshotDatabase.query("VACUUM INTO ?").run(forcedDatabasePath);
      snapshotDatabase.query("VACUUM INTO ?").run(tamperedDatabasePath);
      snapshotDatabase.close(false);
      const tamperedRetiredAsk = new Database(tamperedDatabasePath);
      tamperedRetiredAsk.exec(
        "DROP TRIGGER execution_lease_interruption_retired_ask_update;",
      );
      tamperedRetiredAsk.query(
        `UPDATE execution_lease_interruptions
         SET retired_agent_turn_ask_uid = NULL
         WHERE execution_lease_uid = ?`,
      ).run(execution.lease.executionLeaseUid);
      tamperedRetiredAsk.close(false);
      expect(() =>
        new DurableSpaceLedgerRepository(
          tamperedDatabasePath,
          () => new Date(NOW),
          { budgetAdmissionRuntimePolicy: policy },
        )
      ).toThrow();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      const forced = new DurableSpaceLedgerRepository(
        forcedDatabasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      try {
        expect(() => forced.finalizeBudgetConsumedLeaseForcedCleanup(
          execution.lease.executionLeaseUid,
          workerGeneration,
          supersession!.interruptionSha256,
          new Date(NOW.getTime() + 4_999),
        )).toThrow("preceded its deadline");
        const forcedFinalized =
          forced.finalizeBudgetConsumedLeaseForcedCleanup(
            execution.lease.executionLeaseUid,
            workerGeneration,
            supersession!.interruptionSha256,
            new Date(NOW.getTime() + 5_000),
          );
        expect(forcedFinalized).toMatchObject({
          state: ExecutionLeaseState.REVOKED,
          committedSpaceLedgerSeq: sequenceAfterCutoff,
          turn: { status: TurnStatus.RUNNING },
          agentSession: { state: AgentSessionState.DISCONNECTED },
        });
        expect(forced.listPendingBudgetConsumedLeaseSupersessions())
          .toEqual([]);
      } finally {
        forced.close();
      }
      const forcedRestart = new DurableSpaceLedgerRepository(
        forcedDatabasePath,
        () => new Date(NOW.getTime() + 5_000),
        { budgetAdmissionRuntimePolicy: policy },
      );
      try {
        expect(
          forcedRestart.findBudgetConsumedLeaseSupersession(
            execution.lease.executionLeaseUid,
          )?.finalization?.agentSession?.state,
        ).toBe(AgentSessionState.DISCONNECTED);
      } finally {
        forcedRestart.close();
      }

      expect(() => value.issueNarrowedAgentTurnSuccessorLease(
        clone(ExecutionLeaseSchema, execution.lease),
      )).toThrow("must name its predecessor");
      const acknowledgement = create(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        {
          executionLeaseUid: execution.lease.executionLeaseUid,
          interruptionSha256: supersession!.interruptionSha256,
          cleanupDisposition:
            ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
          idempotencyKey: "ack-consume-supersession",
        },
      );
      const finalized = value.acknowledgeBudgetConsumedLeaseSupersession(
        acknowledgement,
        workerGeneration,
        new Date(NOW.getTime() + 1_000),
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        committedSpaceLedgerSeq: sequenceAfterCutoff,
        turn: { status: TurnStatus.RUNNING },
        agentSession: { state: AgentSessionState.DISCONNECTED },
      });
      expect(
        value.acknowledgeBudgetConsumedLeaseSupersession(
          acknowledgement,
          workerGeneration,
          new Date(NOW.getTime() + 2_000),
        ),
      ).toEqual(finalized);
      expect(value.listPendingBudgetConsumedLeaseSupersessions()).toEqual([]);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);
      expect(value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        settlement,
        settlementBinding,
      )).toEqual(acceptedSettlement);
      const lateSettlement = clone(ReportUsageRequestSchema, settlement);
      lateSettlement.leaseCumulativeUsage!.promptTokenCount = 36n;
      lateSettlement.idempotencyKey = "consume-supersession-late-settlement";
      expect(() => value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        lateSettlement,
        settlementBinding,
      )).toThrow();

      const successor = clone(ExecutionLeaseSchema, execution.lease);
      successor.executionLeaseUid = "exl_budget_consumed_successor";
      successor.nonce = new Uint8Array(32).fill(23);
      successor.hostSignature = new Uint8Array(64).fill(24);
      successor.predecessorExecutionLeaseUid =
        execution.lease.executionLeaseUid;
      successor.authority!.resources!.maximumTokenCount = 15n;
      successor.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          successor.authority!,
        ))
        .digest();
      expect(value.issueNarrowedAgentTurnSuccessorLease(successor))
        .toEqual(successor);
      value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: successor.executionLeaseUid,
          workerRef: successor.workerRef,
          nonce: successor.nonce,
          hostSignature: successor.hostSignature,
        }),
      );
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);

      expect(value.updateBudget(
        update,
        "prn_owner",
        {
          consumedLeaseSupersessions: [{
            executionLeaseUid: execution.lease.executionLeaseUid,
            workerGeneration,
            forceAt,
          }],
        },
      )).toEqual(updated);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_cap_replans",
          ).get() as { count: number }).count,
        ).toBe(1);
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM budget_request_journal
             WHERE idempotency_key = 'consume-wins-update'`,
          ).get() as { count: number }).count,
        ).toBe(1);
      } finally {
        raw.close(false);
      }
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      expect(
        value.findBudgetConsumedLeaseSupersession(
          execution.lease.executionLeaseUid,
        )?.finalization,
      ).toEqual(finalized);
      expect(value.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);
    } finally {
      value.close();
    }
  });
});
