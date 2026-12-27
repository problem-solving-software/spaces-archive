import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  DispatchUsageCapsSchema,
  DispatchStatus,
  UsageCapsSchema,
  TargetUsageCapsSchema,
  TextPartSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionObligationsSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  CreateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
import type {
  HostRouterConfiguration,
  DurableHostConnection,
} from "./host-router.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  appendInducedTerminal,
  attentionSnapshot,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  createThreadRequest,
  deferredValue,
  enableBudgetCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
  workerExchangeRequest,
} from "./host-router-helpers.ts";

describe("BudgetService", () => {
test("keeps private Budgets non-blocking without an offer and gates usage caps on profile.usage", () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    try {
      const connection = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 222), "private-budget-boundary"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 222);
      values.repository.createBudget(
        uid("bgt", 222),
        create(CreateBudgetRequestSchema, {
          budget: create(BudgetDraftSchema, {
            displayName: "Retained private Budget",
            scope: create(BudgetScopeSchema, {
              container: { case: "spaceUid", value: space.spaceUid },
              participantUid: target.participantUid,
              providerRef: "provider.test",
              modelRef: "model.test",
            }),
            window: create(BudgetWindowSchema, {
              kind: BudgetWindowKind.LIFETIME,
            }),
            caps: create(UsageCapsSchema, { maximumTokenCount: 1n }),
          }),
          idempotencyKey: "private-budget",
        }),
        values.principal.principalUid,
      );
      const requestWithCaps = request(
        uid("req", 223),
        "spaces.v1.ConversationService.CreateDispatch",
        CreateDispatchRequestSchema,
        create(CreateDispatchRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          parts: [create(ContentPartSchema, {
            part: {
              case: "text",
              value: create(TextPartSchema, { text: "profile-only caps" }),
            },
          })],
          targetParticipantUids: [target.participantUid],
          usageCaps: create(DispatchUsageCapsSchema, {
            targetCaps: [create(TargetUsageCapsSchema, {
              participantUid: target.participantUid,
              caps: create(UsageCapsSchema, { maximumTokenCount: 80n }),
            })],
          }),
          idempotencyKey: "private-budget-dispatch",
        }),
      );
      const admitted = anyUnpack(successPayload(connection.handleRequest(
        requestWithCaps,
      )), CreateDispatchResponseSchema)!.dispatch!;
      expect(admitted.status).toBe(DispatchStatus.RUNNING);
      expect(admitted.askUid).toBeUndefined();
      expect(admitted.effectiveUsageCaps?.targetCaps[0]?.caps?.maximumTokenCount)
        .toBe(80n);
      expect(values.repository.snapshot(space.spaceUid).asks).toEqual([]);
    } finally {
      values.repository.close();
    }

    const unavailable = fixture();
    try {
      unavailable.configuration.serverHello.capabilities.splice(
        unavailable.configuration.serverHello.capabilities.findIndex(
          (capability) => capability.name === "profile.usage",
        ),
        1,
      );
      const connection = authenticate(
        unavailable.configuration,
        unavailable.pair.privateKey,
      ).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 224), "caps-unavailable"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(
        unavailable.repository,
        space.spaceUid,
        224,
      );
      const before = unavailable.repository.lastSequence(space.spaceUid);
      const denied = connection.handleRequest(request(
        uid("req", 225),
        "spaces.v1.ConversationService.CreateDispatch",
        CreateDispatchRequestSchema,
        create(CreateDispatchRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          targetParticipantUids: [target.participantUid],
          usageCaps: create(DispatchUsageCapsSchema, {
            aggregateCaps: create(UsageCapsSchema, {
              maximumTokenCount: 1n,
            }),
          }),
          idempotencyKey: "caps-unavailable",
        }),
      ));
      expect(
        denied.response.result.case === "error" &&
          denied.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      expect(unavailable.repository.lastSequence(space.spaceUid)).toBe(before);
    } finally {
      unavailable.repository.close();
    }
  });

test("commits a consumed-live Budget update before asynchronous Worker cleanup", async () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    enableBudgetCapability(values);
    const running = deferredValue<void>();
    const pendingAdvance = deferredValue<Uint8Array>();
    let executionLeaseUid = "";
    let workerRef = "";
    let nonce: Uint8Array = new Uint8Array();
    let hostSignature: Uint8Array = new Uint8Array();
    let interruptCount = 0;
    const deliveryOrder: string[] = [];
    const relay: WorkerRelay = {
      start() {
        return workerExchangeRequest({
          case: "consume",
          value: create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid,
            workerRef,
            nonce,
            hostSignature,
          }),
        });
      },
      advance() {
        running.resolve();
        return pendingAdvance.promise;
      },
      interrupt(_generation, body) {
        interruptCount += 1;
        deliveryOrder.push("lease-delivery");
        const acknowledgement = workerExchangeRequest({
          case: "acknowledgeInterruption",
          value: create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
            executionLeaseUid,
            interruptionSha256: createHash("sha256").update(body).digest(),
            cleanupDisposition:
              ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
            idempotencyKey: "public-budget-update-ack",
          }),
        });
        pendingAdvance.resolve(acknowledgement);
        return acknowledgement;
      },
      finish() {
        return new Uint8Array();
      },
      abort() {
        return new Uint8Array();
      },
    };
    const coordinator = new HostWorkerExecutionCoordinator(
      values.repository,
      relay,
    );
    try {
      const configuration: HostRouterConfiguration = {
        ...values.configuration,
        budgetUpdateController: coordinator,
      };
      const connection = authenticate(
        configuration,
        values.pair.privateKey,
      ).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 229), "consumed-budget-update"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 229);
      admitHostedAgent(values.repository, space.spaceUid, 900);
      const budgetDraft = (maximumTokenCount: bigint) =>
        create(BudgetDraftSchema, {
          displayName: "Consumed live Budget",
          scope: create(BudgetScopeSchema, {
            container: { case: "spaceUid", value: space.spaceUid },
            participantUid: target.participantUid,
            providerRef: "provider.test",
            modelRef: "model.test",
          }),
          window: create(BudgetWindowSchema, {
            kind: BudgetWindowKind.LIFETIME,
          }),
          caps: create(UsageCapsSchema, { maximumTokenCount }),
        });
      const budget = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 230),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        create(CreateBudgetRequestSchema, {
          budget: budgetDraft(100n),
          idempotencyKey: "consumed-live-budget",
        }),
      ))), CreateBudgetResponseSchema)!.budget!.budget!;
      const dispatch = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 231),
          space.spaceUid,
          space.defaultThreadUid,
          [target.participantUid],
          "consumed-live-dispatch",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const inputTurn = values.repository.findTurnView(
        dispatch.inputTurnUid,
      )!.turn!;
      const targetTurnUid = dispatch.targets[0]!.turnUid;
      const context = create(MaterializedExecutionContextSchema, {
        inputTurnUid: inputTurn.turnUid,
        turns: [create(MaterializedTurnSchema, {
          turnUid: inputTurn.turnUid,
          participantUid: inputTurn.participantUid,
          threadUid: inputTurn.threadUid,
          spaceUid: inputTurn.spaceUid,
          contentParts: inputTurn.parts.map((part, partIndex) =>
            create(MaterializedContentPartSchema, {
              partIndex,
              part: clone(ContentPartSchema, part),
            })
          ),
        })],
      });
      const manifest = create(ContextManifestSchema, {
        turnUids: [inputTurn.turnUid],
      });
      manifest.canonicalSha256 = createHash("sha256")
        .update(canonicalProtoBytes(ContextManifestSchema, manifest))
        .digest();
      const authority = create(ExecutionAuthoritySchema, {
        resources: create(ResourceAuthoritySchema, {
          maximumContextBytes: 4_096n,
          maximumTokenCount: 80n,
        }),
        obligations: create(ExecutionObligationsSchema, {
          reportUsage: true,
        }),
      });
      const agentSessionUid = uid("ags", 229);
      const lease = create(ExecutionLeaseSchema, {
        executionLeaseUid: uid("exl", 229),
        workerRef: "worker.public-budget-update",
        principalUid: target.principalUid!,
        participantUid: target.participantUid,
        agentSessionUid,
        dispatchUid: dispatch.dispatchUid,
        turnUid: targetTurnUid,
        contextManifestSha256: manifest.canonicalSha256,
        nonce: new Uint8Array(32).fill(0x29),
        issuedAt: timestamp(),
        expiresAt: timestamp(3_600n),
        hostSignature: new Uint8Array(64).fill(0x2a),
        contextManifest: manifest,
        authority,
        authoritySha256: createHash("sha256")
          .update(canonicalProtoBytes(ExecutionAuthoritySchema, authority))
          .digest(),
        purpose: ExecutionLeasePurpose.AGENT_TURN,
        materializedContextSha256: createHash("sha256")
          .update(canonicalProtoBytes(MaterializedExecutionContextSchema, context))
          .digest(),
      });
      const session = create(AgentSessionSchema, {
        agentSessionUid,
        agentUid: target.agentUid!,
        participantUid: target.participantUid,
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        state: AgentSessionState.READY,
        createdAt: timestamp(),
        updatedAt: timestamp(),
      });
      values.repository.issueAgentTurnExecutionLease(lease, session, context);
      executionLeaseUid = lease.executionLeaseUid;
      workerRef = lease.workerRef;
      nonce = lease.nonce;
      hostSignature = lease.hostSignature;
      const executionResult = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, lease),
      );
      await running.promise;
      const unavailableConnection = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection;
      const unavailable = unavailableConnection.handleRequest(request(
        uid("req", 234),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        create(UpdateBudgetRequestSchema, {
          budgetUid: budget.budgetUid,
          budget: budgetDraft(50n),
          expectedRevisionCount: 1,
          idempotencyKey: "unavailable-consumed-live-budget-update",
        }),
      ));
      expect(
        unavailable.response.result.case === "error" &&
          unavailable.response.result.value.code,
      ).toBe(ErrorCode.UNAVAILABLE);
      expect(
        unavailable.response.result.case === "error" &&
          unavailable.response.result.value.retryable,
      ).toBe(true);
      expect(values.repository.findBudget(budget.budgetUid)?.budget?.revisionCount)
        .toBe(1);
      expect(values.repository.findExecutionLease(executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      expect(values.repository.listPendingBudgetConsumedLeaseSupersessions())
        .toEqual([]);
      const update = create(UpdateBudgetRequestSchema, {
        budgetUid: budget.budgetUid,
        budget: budgetDraft(50n),
        expectedRevisionCount: 1,
        idempotencyKey: "consumed-live-budget-update",
      });
      const routed = connection.handleRequest(request(
        uid("req", 232),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        update,
      ));
      const response = anyUnpack(
        successPayload(routed),
        UpdateBudgetResponseSchema,
      )!;
      expect(response.budget?.budget?.revisionCount).toBe(2);
      expect(values.repository.findExecutionLease(executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(values.repository.listPendingBudgetConsumedLeaseSupersessions())
        .toHaveLength(1);
      expect(interruptCount).toBe(0);
      expect(routed.afterResponse).toBeDefined();

      const responseLossReplay = connection.handleRequest(request(
        uid("req", 233),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        update,
      ));
      expect(
        anyUnpack(
          successPayload(responseLossReplay),
          UpdateBudgetResponseSchema,
        ),
      ).toEqual(response);
      expect(responseLossReplay.afterResponse).toBeDefined();
      expect(interruptCount).toBe(0);

      deliveryOrder.push("response-handoff");
      responseLossReplay.afterResponse!();
      const interrupted = await executionResult;
      expect(interrupted.outcome).toBe("interrupted");
      expect(interruptCount).toBe(1);
      expect(deliveryOrder).toEqual(["response-handoff", "lease-delivery"]);
      expect(values.repository.listPendingBudgetConsumedLeaseSupersessions())
        .toEqual([]);
      expect(values.repository.findTurnView(targetTurnUid)?.turn?.status)
        .toBe(TurnStatus.RUNNING);
      expect(values.repository.findAgentSession(lease.agentSessionUid!)?.state)
        .toBe(AgentSessionState.DISCONNECTED);

      const replay = connection.handleRequest(request(
        uid("req", 235),
        "spaces.v1.BudgetService.UpdateBudget",
        UpdateBudgetRequestSchema,
        update,
      ));
      expect(anyUnpack(successPayload(replay), UpdateBudgetResponseSchema))
        .toEqual(response);
      expect(replay.afterResponse).toBeUndefined();
      expect(interruptCount).toBe(1);
    } finally {
      values.repository.close();
    }
  });
});

describe("Attention capability metadata", () => {
test("rejects missing core.attention limit names", () => {
    const values = fixture();
    try {
      const capability = values.configuration.serverHello.capabilities.find(
        (candidate) => candidate.name === "core.attention",
      )!;
      delete capability.limits.max_attention_recent_results;
      expect(() => new DurableHostRouter(values.configuration))
        .toThrow("core.attention/1 metadata is invalid");
    } finally {
      values.repository.close();
    }
  });

test("rejects extra core.attention limit names", () => {
    const values = fixture();
    try {
      const capability = values.configuration.serverHello.capabilities.find(
        (candidate) => candidate.name === "core.attention",
      )!;
      capability.limits.max_attention_extra = 1n;
      expect(() => new DurableHostRouter(values.configuration))
        .toThrow("core.attention/1 metadata is invalid");
    } finally {
      values.repository.close();
    }
  });
});

describe("Attention recent results", () => {
test("projects visible induced terminal results and suppresses them at the thread cursor", () => {
    let now = FIXED_DATE;
    const values = fixture(undefined, 1, () => now);
    const configuration = { ...values.configuration, clock: () => now };
    let connection: DurableHostConnection | undefined;
    try {
      connection = authenticate(configuration, values.pair.privateKey).connection;
      const visible = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 540), "recent-visible", "Visible"),
      )), CreateSpaceResponseSchema)!.space!;
      const hidden = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 541), "recent-hidden", "Hidden"),
      )), CreateSpaceResponseSchema)!.space!;
      const visibleAgent = admitHostedAgent(values.repository, visible.spaceUid, 540);
      const hiddenAgent = admitHostedAgent(values.repository, hidden.spaceUid, 541);
      const visibleDispatch = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 542), visible.spaceUid, visible.defaultThreadUid,
          [visibleAgent.participantUid], "recent-visible-dispatch",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const hiddenDispatch = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 543), hidden.spaceUid, hidden.defaultThreadUid,
          [hiddenAgent.participantUid], "recent-hidden-dispatch",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const visibleTerminal = appendInducedTerminal(
        values.repository, visibleDispatch, DispatchStatus.COMPLETED, timestamp(10n),
      );
      appendInducedTerminal(
        values.repository, hiddenDispatch, DispatchStatus.FAILED, timestamp(11n),
      );
      values.authorization.deniedSpaceUids.add(hidden.spaceUid);

      const initial = attentionSnapshot(connection, configuration.serverHello.hostUid, 544);
      expect(initial.recentResults.map(({ dispatchUid }) => dispatchUid))
        .toEqual([visibleDispatch.dispatchUid]);
      expect(initial.recentResults[0]).toMatchObject({
        status: DispatchStatus.COMPLETED,
        spaceUid: visible.spaceUid,
        threadUid: visible.defaultThreadUid,
        completedSeq: visibleTerminal.seq,
      });
      expect(initial.recentResults.some(({ spaceUid }) => spaceUid === hidden.spaceUid))
        .toBe(false);
      expect(initial.projection?.complete).toBe(true);

      const events: EventEnvelope[] = [];
      connection.attachEventSink((event) => { events.push(event); return true; });
      values.repository.setReadCursor(
        visible.spaceUid,
        visible.defaultThreadUid,
        values.participant.participantUid,
        visibleTerminal.seq,
      );
      connection.pumpSubscriptions();
      const suppressedEvent = events.at(-1);
      const suppressed = suppressedEvent?.event.case === "attention"
        ? suppressedEvent.event.value
        : undefined;
      expect(suppressed?.recentResults).toEqual([]);
    } finally {
      connection?.close();
      values.repository.close();
    }
  });

test("expires results at ten minutes and reports exact cap omissions", () => {
    let now = FIXED_DATE;
    const values = fixture(undefined, 1, () => now);
    const attention = values.configuration.serverHello.capabilities.find(
      ({ name }) => name === "core.attention",
    )!;
    attention.limits.max_attention_recent_results = 1n;
    const configuration = { ...values.configuration, clock: () => now };
    let connection: DurableHostConnection | undefined;
    try {
      connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 550), "recent-cap", "Cap"),
      )), CreateSpaceResponseSchema)!.space!;
      const agent = admitHostedAgent(values.repository, space.spaceUid, 550);
      const dispatches = [];
      for (const index of [551, 552, 553]) {
        const dispatch = anyUnpack(successPayload(connection.handleRequest(
          createDispatchRequest(
            uid("req", index), space.spaceUid, space.defaultThreadUid,
            [agent.participantUid], `recent-cap-${index}`,
          ),
        )), CreateDispatchResponseSchema)!.dispatch!;
        appendInducedTerminal(values.repository, dispatch, DispatchStatus.COMPLETED, timestamp(BigInt(index)));
        dispatches.push(dispatch);
      }
      const bounded = attentionSnapshot(connection, configuration.serverHello.hostUid, 554);
      expect(bounded.recentResults).toHaveLength(1);
      expect(bounded.recentResults[0]?.dispatchUid).toBe(dispatches[2]?.dispatchUid);
      expect(bounded.projection?.omittedRecentResultCount).toBe(2);
      expect(bounded.projection?.complete).toBe(false);

      now = new Date(FIXED_DATE.getTime() + 10 * 60_000 + 1_000);
      const events: EventEnvelope[] = [];
      connection.attachEventSink((event) => { events.push(event); return true; });
      const secondThread = anyUnpack(successPayload(connection.handleRequest(
        createThreadRequest(uid("req", 555), space.spaceUid, "Expiry trigger", "expiry-trigger"),
      )), CreateThreadResponseSchema)!.thread!;
      values.repository.setReadCursor(
        space.spaceUid,
        secondThread.threadUid,
        values.participant.participantUid,
        0n,
      );
      connection.pumpSubscriptions();
      const expiredEvent = events.at(-1);
      const expired = expiredEvent?.event.case === "attention"
        ? expiredEvent.event.value
        : undefined;
      expect(expired?.recentResults).toEqual([]);
      expect(expired?.projection?.omittedRecentResultCount).toBe(0);
      expect(expired?.projection?.complete).toBe(true);
    } finally {
      connection?.close();
      values.repository.close();
    }
  });
});
