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
  AskKind,
  AskState,
  DispatchUsageCapsSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnAskIntentSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  RequestAgentTurnAskRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableAskAlreadyResolvedError,
  DurableBudgetConsumedControlUnavailableError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  createAgentTurnAskRuntime,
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
  seed,
  timestamp,
  tokenDraft,
  workerExchangeRequest,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("coordinates a live consumed Budget supersession through exact Worker control", async () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(26),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const value = new DurableSpaceLedgerRepository(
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
          idempotencyKey: "coordinated-supersession-budget",
        }),
        "prn_owner",
      );
      const admitted = dispatchAdmission(
        "dsp_coordinated_supersession",
        "trn_input_coordinated_supersession",
        "trn_target_coordinated_supersession",
        "cost-admission",
      );
      value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        admitted.append,
        admitted.response,
        admitted.idempotency,
        {
          askUid: "ask_00000000000070008000000000000016",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      const execution = executionFor(
        "dsp_coordinated_supersession",
        "trn_input_coordinated_supersession",
        "trn_target_coordinated_supersession",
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
        "spaces.test.coordinated-supersession-state.v1";
      value.issueAgentTurnExecutionLease(
        execution.lease,
        execution.session,
        execution.context,
      );

      const running = deferredValue<void>();
      const pendingAdvance = deferredValue<Uint8Array>();
      let advanceCount = 0;
      let staleAskDeliveries = 0;
      let interrupts = 0;
      let finishes = 0;
      const relay: WorkerRelay = {
        start() {
          return workerExchangeRequest({
            case: "consume",
            value: create(ConsumeExecutionLeaseRequestSchema, {
              executionLeaseUid: execution.lease.executionLeaseUid,
              workerRef: execution.lease.workerRef,
              nonce: execution.lease.nonce,
              hostSignature: execution.lease.hostSignature,
            }),
          });
        },
        advance(_generation, body) {
          advanceCount += 1;
          const priorResponse = fromBinary(
            WorkerLeaseExchangeResponseSchema,
            body,
          );
          if (priorResponse.response.case === "requestAsk") {
            staleAskDeliveries += 1;
            return pendingAdvance.promise;
          }
          if (advanceCount === 1) {
            return workerExchangeRequest({
              case: "bindProvider",
              value: create(BindAgentSessionProviderRequestSchema, {
                executionLeaseUid: execution.lease.executionLeaseUid,
                providerSessionRef:
                  "provider-session-coordinated-supersession",
                providerSessionPersistence:
                  AgentProviderSessionPersistence.PERSISTENT,
                idempotencyKey:
                  "bind-coordinated-supersession-session",
              }),
            });
          }
          if (advanceCount === 2) {
            return workerExchangeRequest({
              case: "bindTurnProvider",
              value: create(BindAgentTurnProviderRequestSchema, {
                executionLeaseUid: execution.lease.executionLeaseUid,
                providerTurnRef:
                  "provider-turn-coordinated-supersession",
                idempotencyKey: "bind-coordinated-supersession-turn",
              }),
            });
          }
          if (advanceCount === 3) {
            return workerExchangeRequest({
              case: "reportUsage",
              value: create(ReportUsageRequestSchema, {
                executionLeaseUid: execution.lease.executionLeaseUid,
                leaseCumulativeUsage: create(TurnUsageSchema, {
                  promptTokenCount: 30n,
                }),
                sourceEvidenceSha256: new Uint8Array(32).fill(27),
                idempotencyKey: "coordinated-supersession-usage",
              }),
            });
          }
          return workerExchangeRequest({
            case: "requestAsk",
            value: create(RequestAgentTurnAskRequestSchema, {
              executionLeaseUid: execution.lease.executionLeaseUid,
              acknowledgedProgressSeq: 0n,
              intent: create(AgentTurnAskIntentSchema, {
                kind: AskKind.QUESTION,
                prompt: "May this Budgeted execution continue?",
                allowsFreeText: true,
              }),
              idempotencyKey: "coordinated-budget-worker-ask",
            }),
          });
        },
        interrupt(_generation, body) {
          interrupts += 1;
          if (interrupts === 1) {
            throw new Error("injected first Budget interruption failure");
          }
          const acknowledgement = workerExchangeRequest({
            case: "acknowledgeInterruption",
            value: create(
              AcknowledgeExecutionLeaseInterruptionRequestSchema,
              {
                executionLeaseUid: execution.lease.executionLeaseUid,
                interruptionSha256: createHash("sha256")
                  .update(body)
                  .digest(),
                cleanupDisposition:
                  ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
                idempotencyKey:
                  "coordinated-supersession-acknowledgement",
              },
            ),
          });
          pendingAdvance.resolve(acknowledgement);
          return acknowledgement;
        },
        finish(_generation, body) {
          finishes += 1;
          const response = fromBinary(
            WorkerLeaseExchangeResponseSchema,
            body,
          );
          expect(response.response.case).toBe("acknowledgeInterruption");
          return new Uint8Array();
        },
        abort() {
          return new Uint8Array();
        },
      };
      const coordinatedAskUid =
        "ask_00000000000070008000000000000044";
      const coordinator = new HostWorkerExecutionCoordinator(value, relay, {
        agentTurnAskRuntime:
          createAgentTurnAskRuntime(() => {
            running.resolve();
            return coordinatedAskUid;
          }),
      });
      const executionResult = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, execution.lease),
      );
      await running.promise;

      const forceAt = timestamp(new Date(NOW.getTime() + 5_000));
      expect(() => value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          budget: tokenDraft(50n),
          expectedRevisionCount: 1,
          idempotencyKey: "missing-coordinated-supersession-control",
        }),
        "prn_owner",
        { resolveConsumedLeaseSupersession: () => undefined },
      )).toThrow(DurableBudgetConsumedControlUnavailableError);
      expect(value.findBudget(BUDGET_UID)?.budget?.revisionCount).toBe(1);
      expect(value.findExecutionLease(execution.lease.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(value.listPendingBudgetConsumedLeaseSupersessions()).toEqual([]);
      expect(
        value.findAgentSession(execution.session.agentSessionUid)?.state,
      ).toBe(AgentSessionState.WAITING_ASK);
      expect(value.snapshot("spc_alpha").asks.find(({ askUid }) =>
        askUid === coordinatedAskUid
      )?.state).toBe(AskState.PENDING);
      const answerPromise = coordinator.answerAsk(
        create(AnswerAskRequestSchema, {
          askUid: coordinatedAskUid,
          text: "Prepared immediately before the Budget cutoff",
          idempotencyKey: "coordinated-budget-public-answer",
        }),
        {
          sessionUid: "ses_coordinated_budget_answer",
          principalUid: "prn_owner",
          participantUid: "prt_owner",
        },
        new AbortController().signal,
      );

      const resolvedExecutionLeaseUids: string[] = [];
      value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          budget: tokenDraft(50n),
          expectedRevisionCount: 1,
          idempotencyKey: "coordinated-supersession-update",
        }),
        "prn_owner",
        {
          resolveConsumedLeaseSupersession: (executionLeaseUid) => {
            resolvedExecutionLeaseUids.push(executionLeaseUid);
            return coordinator.budgetConsumedLeaseSupersessionControl(
              executionLeaseUid,
              forceAt,
            );
          },
        },
      );
      expect(resolvedExecutionLeaseUids)
        .toEqual([execution.lease.executionLeaseUid]);
      coordinator.adoptBudgetConsumedLeaseSupersession(
        execution.lease.executionLeaseUid,
      );
      await expect(
        coordinator.interruptBudgetConsumedLeaseSupersession(
          execution.lease.executionLeaseUid,
        ),
      ).rejects.toThrow("WORKER_BUDGET_SUPERSESSION_DELIVERY_FAILED");
      expect(value.findBudget(BUDGET_UID)?.budget?.revisionCount).toBe(2);
      expect(value.listPendingBudgetConsumedLeaseSupersessions())
        .toHaveLength(1);
      const interrupted =
        await coordinator.interruptBudgetConsumedLeaseSupersession(
          execution.lease.executionLeaseUid,
        );
      expect(interrupted).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        acknowledgement: {
          state: ExecutionLeaseState.REVOKED,
          turn: { status: TurnStatus.RUNNING },
          agentSession: { state: AgentSessionState.DISCONNECTED },
        },
      });
      expect(await executionResult).toEqual(interrupted);
      await expect(answerPromise).rejects.toThrow(
        DurableAskAlreadyResolvedError,
      );
      expect(staleAskDeliveries).toBe(0);
      expect(interrupts).toBe(2);
      expect(finishes).toBe(1);
      expect(value.listPendingBudgetConsumedLeaseSupersessions()).toEqual([]);
      expect(value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === execution.lease.turnUid
      )?.status).toBe(TurnStatus.RUNNING);
    } finally {
      value.close();
    }
  });

test("resumes partial Budget and aggregate spend only under narrowed authority", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(4),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
      allocateAggregate: ({
        requestedAggregateCaps,
        targets,
      }: {
        requestedAggregateCaps: MessageShape<typeof UsageCapsSchema>;
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
        }[];
      }) => targets.map((target) => ({
        participantUid: target.participant.participantUid,
        caps: clone(UsageCapsSchema, requestedAggregateCaps),
      })),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "successor-token-budget",
      }),
      "prn_owner",
    );
    const admitted = dispatchAdmission(
      "dsp_narrowed_successor",
      "trn_input_narrowed_successor",
      "trn_target_narrowed_successor",
      "cost-admission",
    );
    const created = admitted.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const aggregateCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 80n,
      }),
    });
    created.value.dispatch!.requestedUsageCaps = aggregateCaps;
    admitted.response.dispatch!.requestedUsageCaps = clone(
      DispatchUsageCapsSchema,
      aggregateCaps,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admitted.append,
      admitted.response,
      admitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000012",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const execution = executionFor(
      "dsp_narrowed_successor",
      "trn_input_narrowed_successor",
      "trn_target_narrowed_successor",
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
    execution.session.providerStateRef = "spaces.test.provider-state.v1";
    value.issueAgentTurnExecutionLease(
      execution.lease,
      execution.session,
      execution.context,
    );
    value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      workerRef: execution.lease.workerRef,
      nonce: execution.lease.nonce,
      hostSignature: execution.lease.hostSignature,
    }));
    value.bindAgentSessionProvider(
      create(BindAgentSessionProviderRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        providerSessionRef: "provider-session-narrowed-successor",
        idempotencyKey: "bind-session-narrowed-successor",
        providerSessionPersistence:
          AgentProviderSessionPersistence.PERSISTENT,
      }),
    );
    value.bindAgentTurnProvider(create(BindAgentTurnProviderRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      providerTurnRef: "provider-turn-narrowed-successor",
      idempotencyKey: "bind-turn-narrowed-successor",
    }));
    const predecessorReport = create(ReportUsageRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      leaseCumulativeUsage: create(TurnUsageSchema, {
        promptTokenCount: 30n,
      }),
      sourceEvidenceSha256: new Uint8Array(32).fill(12),
      idempotencyKey: "narrowed-predecessor-30",
    });
    const predecessorResponse = value.reportAgentTurnLeaseUsage(
      execution.lease.workerRef,
      predecessorReport,
    );
    expect(predecessorResponse.stopRequired).toBe(false);
    value.disconnectResumableAgentTurnExecution(
      execution.lease.executionLeaseUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: "Worker disconnected after partial spend",
        retryable: true,
      }),
    );
    const sequenceBeforeSuccessor = value.lastSequence("spc_alpha");
    value.close();

    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      const successor = clone(ExecutionLeaseSchema, execution.lease);
      successor.executionLeaseUid = "exl_budget_narrowed_successor";
      successor.nonce = new Uint8Array(32).fill(2);
      successor.hostSignature = new Uint8Array(64).fill(6);
      successor.predecessorExecutionLeaseUid =
        execution.lease.executionLeaseUid;
      successor.authority!.resources!.maximumTokenCount = 50n;
      successor.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          successor.authority!,
        ))
        .digest();

      const wider = clone(ExecutionLeaseSchema, successor);
      wider.executionLeaseUid = "exl_budget_wider_successor";
      wider.nonce = new Uint8Array(32).fill(3);
      wider.authority!.resources!.maximumTokenCount = 51n;
      wider.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          wider.authority!,
        ))
        .digest();
      expect(() => value.issueNarrowedAgentTurnSuccessorLease(wider))
        .toThrow("exceeds");

      const changedSubject = clone(ExecutionLeaseSchema, successor);
      changedSubject.executionLeaseUid = "exl_budget_changed_successor";
      changedSubject.nonce = new Uint8Array(32).fill(4);
      changedSubject.workerRef = "worker.changed";
      expect(() =>
        value.issueNarrowedAgentTurnSuccessorLease(changedSubject)
      ).toThrow("changed signed authority or subject");

      expect(() => value.issueCompatibleAgentTurnSuccessorLease(successor))
        .toThrow("changed signed authority or subject");
      expect(value.issueNarrowedAgentTurnSuccessorLease(successor))
        .toEqual(successor);
      expect(value.issueNarrowedAgentTurnSuccessorLease(successor))
        .toEqual(successor);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceBeforeSuccessor);
      expect(
        value.reportAgentTurnLeaseUsage(
          execution.lease.workerRef,
          predecessorReport,
        ),
      ).toEqual(predecessorResponse);

      value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: successor.executionLeaseUid,
          workerRef: successor.workerRef,
          nonce: successor.nonce,
          hostSignature: successor.hostSignature,
        }),
      );
      expect(value.lastSequence("spc_alpha")).toBe(sequenceBeforeSuccessor);
      const successorReport = create(ReportUsageRequestSchema, {
        executionLeaseUid: successor.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 50n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(13),
        idempotencyKey: "narrowed-successor-50",
      });
      expect(
        value.reportAgentTurnLeaseUsage(
          successor.workerRef,
          successorReport,
        ).stopRequired,
      ).toBe(true);
      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
      });
      value.completeExecutionLease(
        create(CompleteExecutionLeaseRequestSchema, {
          executionLeaseUid: successor.executionLeaseUid,
          resultSha256: createHash("sha256")
            .update(canonicalProtoBytes(
              AgentTurnCompletionSchema,
              completion,
            ))
            .digest(),
          agentTurn: completion,
          finalLeaseCumulativeUsage: clone(
            TurnUsageSchema,
            successorReport.leaseCumulativeUsage!,
          ),
          idempotencyKey: "complete-narrowed-successor",
          finalProgressSeq: 0n,
        }),
      );
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.spent
          ?.promptTokenCount,
      ).toBe(80n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(0n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.remainingCaps
          ?.maximumTokenCount,
      ).toBe(20n);

      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM execution_lease_budget_bindings
             WHERE budget_uid = ?`,
          ).get(BUDGET_UID) as { count: number }).count,
        ).toBe(2);
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM execution_lease_aggregate_bindings
             WHERE dispatch_uid = ?`,
          ).get("dsp_narrowed_successor") as { count: number }).count,
        ).toBe(2);
        const aggregate = raw.query(
          `SELECT spent_amount, reserved_amount
           FROM dispatch_aggregate_reservations
           WHERE dispatch_uid = ? AND limit_kind = 1`,
        ).get("dsp_narrowed_successor") as {
          spent_amount: Uint8Array;
          reserved_amount: Uint8Array;
        };
        expect(aggregate.spent_amount).toEqual(
          new Uint8Array([0, 0, 0, 0, 0, 0, 0, 80]),
        );
        expect(aggregate.reserved_amount).toEqual(new Uint8Array(8));
      } finally {
        raw.close(false);
      }
    } finally {
      value.close();
    }
  });
});
