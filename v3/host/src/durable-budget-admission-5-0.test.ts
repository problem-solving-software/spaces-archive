import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import {
  AskState,
  DispatchSchema,
  DispatchTargetSchema,
  DispatchUsageCapsSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentSessionState,
  AgentTurnCompletionSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableAskAlreadyResolvedError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
import {
  BUDGET_UID,
  NOW,
  deferredValue,
  dispatchAdmission,
  executionFor,
  path,
  prepareWaitingAgentTurnAsk,
  seed,
  timestamp,
  tokenDraft,
  workerExchangeRequest,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("atomically suspends exact siblings after shared-cap overrun", async () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(12),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
      allocateAggregate: ({
        targets,
      }: {
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
        }[];
      }) => targets.map((target, index) => ({
        participantUid: target.participant.participantUid,
        caps: create(UsageCapsSchema, {
          maximumTokenCount: index === 0 ? 60n : 20n,
        }),
      })),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.admitParticipant(
      "spc_alpha",
      create(ParticipantSchema, {
        participantUid: "prt_agent_three",
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Agent Three",
        agentUid: "agt_three",
        principalUid: "prn_agent_three",
        createdAt: timestamp(),
      }),
    );
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "aggregate-suspension-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_aggregate_suspension",
      "trn_input_aggregate_suspension",
      "trn_target_aggregate_suspension_one",
      "cost-admission",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const secondTurn = clone(TurnSchema, created.value.targetTurns[0]!);
    secondTurn.turnUid = "trn_target_aggregate_suspension_two";
    secondTurn.participantUid = "prt_agent_two";
    const thirdTurn = clone(TurnSchema, created.value.targetTurns[0]!);
    thirdTurn.turnUid = "trn_target_aggregate_suspension_three";
    thirdTurn.participantUid = "prt_agent_three";
    created.value.targetTurns.push(secondTurn, thirdTurn);
    const dispatch = clone(DispatchSchema, created.value.dispatch!);
    dispatch.targets.push(create(DispatchTargetSchema, {
      participantUid: secondTurn.participantUid,
      turnUid: secondTurn.turnUid,
      turnStatus: TurnStatus.QUEUED,
    }));
    dispatch.targets.push(create(DispatchTargetSchema, {
      participantUid: thirdTurn.participantUid,
      turnUid: thirdTurn.turnUid,
      turnStatus: TurnStatus.QUEUED,
    }));
    dispatch.requestedUsageCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 100n,
      }),
    });
    created.value.dispatch = dispatch;
    input.response.dispatch = clone(DispatchSchema, dispatch);
    input.request.targetParticipantUids.push(
      secondTurn.participantUid,
      thirdTurn.participantUid,
    );
    input.idempotency.requestBytes = canonicalProtoBytes(
      CreateDispatchRequestSchema,
      input.request,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_0000000000007000800000000000000b",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const first = executionFor(
      "dsp_aggregate_suspension",
      "trn_input_aggregate_suspension",
      "trn_target_aggregate_suspension_one",
    );
    first.lease.authority!.resources!.maximumTokenCount = 60n;
    first.lease.authority!.resources!.maximumCost = undefined;
    first.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        first.lease.authority!,
      ))
      .digest();
    const second = executionFor(
      "dsp_aggregate_suspension",
      "trn_input_aggregate_suspension",
      "trn_target_aggregate_suspension_two",
    );
    second.lease.executionLeaseUid = "exl_accounting_sibling";
    second.lease.workerRef = "worker.test.two";
    second.lease.principalUid = "prn_agent_two";
    second.lease.participantUid = "prt_agent_two";
    second.lease.agentSessionUid = "ags_accounting_sibling";
    second.lease.authority!.resources!.maximumTokenCount = 20n;
    second.lease.authority!.resources!.maximumCost = undefined;
    second.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        second.lease.authority!,
      ))
      .digest();
    second.session.agentSessionUid = "ags_accounting_sibling";
    second.session.agentUid = "agt_two";
    second.session.participantUid = "prt_agent_two";
    const third = executionFor(
      "dsp_aggregate_suspension",
      "trn_input_aggregate_suspension",
      "trn_target_aggregate_suspension_three",
    );
    third.lease.executionLeaseUid = "exl_accounting_sibling_issued";
    third.lease.workerRef = "worker.test.three";
    third.lease.principalUid = "prn_agent_three";
    third.lease.participantUid = "prt_agent_three";
    third.lease.agentSessionUid = "ags_accounting_sibling_issued";
    third.lease.authority!.resources!.maximumTokenCount = 20n;
    third.lease.authority!.resources!.maximumCost = undefined;
    third.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        third.lease.authority!,
      ))
      .digest();
    third.session.agentSessionUid = "ags_accounting_sibling_issued";
    third.session.agentUid = "agt_three";
    third.session.participantUid = "prt_agent_three";
    try {
      value.issueAgentTurnExecutionLease(
        first.lease,
        first.session,
        first.context,
      );
      value.issueAgentTurnExecutionLease(
        second.lease,
        second.session,
        second.context,
      );
      value.issueAgentTurnExecutionLease(
        third.lease,
        third.session,
        third.context,
      );
      const issuedGeneration = value.allocateExecutionLeaseWorkerGeneration(
        third.lease.executionLeaseUid,
      );
      const report = create(ReportUsageRequestSchema, {
        executionLeaseUid: first.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 70n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(13),
        idempotencyKey: "aggregate-suspension-70",
      });
      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
      });
      const siblingRunning = deferredValue<void>();
      const siblingAdvance = deferredValue<Uint8Array>();
      let reporterResponseHandoff = false;
      let interruptionAttempts = 0;
      let response:
        MessageShape<typeof ReportUsageResponseSchema> | undefined;
      let coordinator!: HostWorkerExecutionCoordinator;
      const relay: WorkerRelay = {
        start(_generation, body) {
          const lease = fromBinary(ExecutionLeaseSchema, body);
          return workerExchangeRequest({
            case: "consume",
            value: create(ConsumeExecutionLeaseRequestSchema, {
              executionLeaseUid: lease.executionLeaseUid,
              workerRef: lease.workerRef,
              nonce: lease.nonce,
              hostSignature: lease.hostSignature,
            }),
          });
        },
        advance(_generation, body) {
          const exchange = fromBinary(
            WorkerLeaseExchangeResponseSchema,
            body,
          );
          if (exchange.response.case === "consume") {
            const executionLeaseUid =
              exchange.response.value.lease?.executionLeaseUid;
            if (executionLeaseUid === second.lease.executionLeaseUid) {
              siblingRunning.resolve();
              return siblingAdvance.promise;
            }
            return workerExchangeRequest({
              case: "reportUsage",
              value: report,
            });
          }
          if (exchange.response.case === "reportUsage") {
            response = exchange.response.value;
            expect(() =>
              coordinator.budgetConsumedLeaseSupersessionControl(
                second.lease.executionLeaseUid,
              )
            ).toThrow("WORKER_EXECUTION_NOT_ACTIVE");
            reporterResponseHandoff = true;
            return workerExchangeRequest({
              case: "complete",
              value: create(CompleteExecutionLeaseRequestSchema, {
                executionLeaseUid: first.lease.executionLeaseUid,
                resultSha256: createHash("sha256")
                  .update(canonicalProtoBytes(
                    AgentTurnCompletionSchema,
                    completion,
                  ))
                  .digest(),
                agentTurn: completion,
                finalLeaseCumulativeUsage: clone(
                  TurnUsageSchema,
                  report.leaseCumulativeUsage!,
                ),
                idempotencyKey: "aggregate-suspension-complete",
                finalProgressSeq: 0n,
              }),
            });
          }
          throw new Error("unexpected accounting suspension response");
        },
        interrupt() {
          expect(reporterResponseHandoff).toBe(true);
          interruptionAttempts += 1;
          throw new Error("injected accounting interruption failure");
        },
        finish() {
          return new Uint8Array();
        },
        abort() {
          return new Uint8Array();
        },
      };
      coordinator = new HostWorkerExecutionCoordinator(value, relay);
      void coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, second.lease),
      );
      await siblingRunning.promise;
      const secondGenerationBeforeCutoff =
        value.findExecutionLeaseWorkerGeneration(
          second.lease.executionLeaseUid,
        )!;
      const waitingAsk = prepareWaitingAgentTurnAsk(
        value,
        second.lease,
        secondGenerationBeforeCutoff,
        "ask_accounting_sibling_cutoff",
        "accounting-sibling-cutoff",
      );
      const sequenceBeforeCutoff = value.lastSequence("spc_alpha");
      const attentionBeforeCutoff = value.attentionSequence();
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
      const reporterResult = await coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, first.lease),
      );
      expect(reporterResult.outcome).toBe("completed");
      expect(interruptionAttempts).toBe(1);
      if (response === undefined) {
        throw new Error("reporter response was not handed off");
      }
      expect(response.stopRequired).toBe(true);
      expect(response.exceeded?.violations).toHaveLength(1);
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations,
      ).toHaveLength(1);
      expect(
        value.findExecutionLease(second.lease.executionLeaseUid)?.state,
      ).toBe(ExecutionLeaseState.REVOKED);
      expect(
        value.findAgentSession(second.session.agentSessionUid)?.state,
      ).toBe(AgentSessionState.RUNNING);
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
      const cutoffEvents = value.replay(
        "spc_alpha",
        sequenceBeforeCutoff + 1n,
      );
      const retiredAskEnvelope = cutoffEvents.find((envelope) =>
        envelope.event.case === "ledger" &&
        envelope.event.value.event.case === "askResolved" &&
        envelope.event.value.event.value.askUid === waitingAsk.askUid
      );
      expect(retiredAskEnvelope).toBeDefined();
      expect(observedCommits).toEqual(
        cutoffEvents.map((envelope) => ({
          spaceUid: "spc_alpha",
          firstSequence: envelope.seq,
          lastSequence: envelope.seq,
        })),
      );
      expect(value.attentionSequence()).toBe(attentionBeforeCutoff + 3n);
      expect(observedAttention).toEqual([
        attentionBeforeCutoff + 1n,
        attentionBeforeCutoff + 2n,
        attentionBeforeCutoff + 3n,
      ]);
      const suspension = value.findAccountingCapSiblingSuspension(
        second.lease.executionLeaseUid,
      );
      expect(suspension).toMatchObject({
        triggerExecutionLeaseUid: first.lease.executionLeaseUid,
        triggerIdempotencyKey: report.idempotencyKey,
        triggerTurnUid: first.lease.turnUid,
        dispatchUid: first.lease.dispatchUid,
        priorLeaseState: ExecutionLeaseState.CONSUMED,
      });
      const secondGeneration = suspension?.workerGeneration;
      expect(secondGeneration).toBe(secondGenerationBeforeCutoff);
      expect(suspension?.interruption?.reasonRef)
        .toBe("accounting_cap_exceeded");
      expect(
        value.findExecutionLeaseInterruption(
          second.lease.executionLeaseUid,
        )?.retiredAgentTurnAskUid,
      ).toBe(waitingAsk.askUid);
      expect(
        value.listAccountingCapSiblingSuspensionsForTrigger(
          first.lease.executionLeaseUid,
          report.idempotencyKey,
        ),
      ).toHaveLength(2);
      expect(
        value.findExecutionLease(third.lease.executionLeaseUid)?.state,
      ).toBe(ExecutionLeaseState.REVOKED);
      const issuedSuspension =
        value.findAccountingCapSiblingSuspension(
          third.lease.executionLeaseUid,
        );
      expect(issuedSuspension).toMatchObject({
        priorLeaseState: ExecutionLeaseState.ISSUED,
      });
      expect(issuedSuspension?.workerGeneration).toBeUndefined();
      expect(issuedSuspension?.interruption).toBeUndefined();
      expect(
        issuedSuspension?.pendingGenerationTeardown?.request.workerGeneration,
      ).toBe(issuedGeneration);
      expect(
        issuedSuspension?.pendingGenerationTeardown?.receipt,
      ).toBeUndefined();
      expect(
        value.findAgentSession(third.session.agentSessionUid)?.state,
      ).toBe(AgentSessionState.DISCONNECTED);
      expect(
        value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === third.lease.turnUid
        )?.status,
      ).toBe(TurnStatus.QUEUED);
      expect(value.reportAgentTurnLeaseUsage(
        first.lease.workerRef,
        report,
      )).toEqual(response);
      const commitCountAfterCutoff = observedCommits.length;
      expect(value.reportAgentTurnLeaseUsage(
        first.lease.workerRef,
        report,
      )).toEqual(response);
      expect(observedCommits).toHaveLength(commitCountAfterCutoff);
      expect(observedAttention).toHaveLength(3);
      expect(() => value.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: waitingAsk.askUid,
          executionLeaseUid: second.lease.executionLeaseUid,
          deliverySha256: waitingAsk.deliverySha256,
          idempotencyKey: "late-accounting-cutoff-ask-ack",
        }),
        secondGenerationBeforeCutoff,
      )).toThrow("Ask is already resolved");
      expect(() => value.prepareAgentTurnAskAnswer(
        waitingAsk.answerRequest,
        waitingAsk.actor,
      )).toThrow(DurableAskAlreadyResolvedError);
      const siblingSettlement = create(ReportUsageRequestSchema, {
        executionLeaseUid: second.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 1n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(14),
        settlementAfterRevocation: true,
        idempotencyKey: "accounting-sibling-settlement",
      });
      expect(value.reportAgentTurnLeaseUsage(
        second.lease.workerRef,
        siblingSettlement,
        {
          workerGeneration: secondGenerationBeforeCutoff,
          interruptionSha256: suspension!.interruptionSha256!,
        },
      )).toMatchObject({
        attribution: {
          cumulativeUsage: { promptTokenCount: 1n },
          terminal: false,
        },
        stopRequired: true,
      });
      const sequenceAfterCutoff = value.lastSequence("spc_alpha");
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      expect(
        value.listPendingAccountingCapSiblingSuspensions(),
      ).toHaveLength(1);
      expect(
        value.listPendingBudgetPreconsumeGenerationTeardowns().map(
          ({ predecessorExecutionLeaseUid }) =>
            predecessorExecutionLeaseUid
        ),
      ).toEqual([third.lease.executionLeaseUid]);
      expect(
        value.findAccountingCapSiblingSuspension(
          second.lease.executionLeaseUid,
        )?.interruptionSha256,
      ).toEqual(suspension?.interruptionSha256);
      const finalized = value.acknowledgeAccountingCapSiblingSuspension(
        create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
          executionLeaseUid: second.lease.executionLeaseUid,
          interruptionSha256: suspension!.interruptionSha256!,
          cleanupDisposition:
            ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
          idempotencyKey: "ack-accounting-sibling",
        }),
        secondGeneration!,
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        committedSpaceLedgerSeq: sequenceAfterCutoff,
        turn: { status: TurnStatus.RUNNING },
        agentSession: { state: AgentSessionState.DISCONNECTED },
      });
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAfterCutoff);
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      expect(
        value.findAccountingCapSiblingSuspension(
          second.lease.executionLeaseUid,
        )?.finalization,
      ).toEqual(finalized);
      value.close();
      const raw = new Database(databasePath);
      try {
        raw.exec(
          `DROP TRIGGER budget_preconsume_generation_teardown_request_delete;
           DROP TRIGGER accounting_cap_sibling_suspensions_delete;`,
        );
        raw.query(
          `DELETE FROM budget_preconsume_generation_teardown_requests
           WHERE predecessor_execution_lease_uid = ?`,
        ).run(third.lease.executionLeaseUid);
        raw.query(
          `DELETE FROM accounting_cap_sibling_suspensions
           WHERE execution_lease_uid = ?`,
        ).run(third.lease.executionLeaseUid);
      } finally {
        raw.close(false);
      }
      expect(() =>
        new DurableSpaceLedgerRepository(
          databasePath,
          () => new Date(NOW),
          { budgetAdmissionRuntimePolicy: policy },
        )
      ).toThrow("accounting suspension trigger-set witness is invalid");
    } finally {
      value.close();
    }
  });
});
