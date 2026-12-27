import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  executionFor,
  path,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";
import {
  intelligenceBudgetPolicy,
} from "./durable-intelligence-turn-budget-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { HostRouterConfiguration } from "./host-router.ts";
import {
  admitHostedAgent,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  enableBudgetCapability,
  FIXED_DATE,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

test("public Budget replan delivers Intelligence cancellation after response handoff", () => {
  const routing = fixture(undefined, 1, () => FIXED_DATE, true);
  enableBudgetCapability(routing);
  const repository = new DurableSpaceLedgerRepository(
    path(),
    () => new Date(FIXED_DATE),
    { budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy("intelligence") },
  );
  const order: string[] = [];
  repository.setIntelligenceAccountingCapSiblingDelivery(() => {
    order.push("intelligence-delivery");
  });
  const configuration: HostRouterConfiguration = {
    ...routing.configuration,
    repository,
  };
  try {
    const connection = authenticate(
      configuration,
      routing.pair.privateKey,
    ).connection;
    const space = anyUnpack(successPayload(connection.handleRequest(
      createSpaceRequest(uid("req", 8_601), "fm-replan-router"),
    )), CreateSpaceResponseSchema)!.space!;
    const target = admitHostedAgent(repository, space.spaceUid, 8_602);
    admitHostedAgent(repository, space.spaceUid, 900);
    const budgetDraft = tokenDraft(100n);
    budgetDraft.scope!.container = {
      case: "spaceUid",
      value: space.spaceUid,
    };
    budgetDraft.scope!.participantUid = target.participantUid;
    budgetDraft.scope!.providerRef = "apple";
    budgetDraft.scope!.modelRef = "apple.default";
    const budget = anyUnpack(successPayload(connection.handleRequest(request(
      uid("req", 8_603),
      "spaces.v1.BudgetService.CreateBudget",
      CreateBudgetRequestSchema,
      create(CreateBudgetRequestSchema, {
        budget: budgetDraft,
        idempotencyKey: "router-intelligence-budget",
      }),
    ))), CreateBudgetResponseSchema)!.budget!.budget!;
    const dispatchRoute = connection.handleRequest(
      createDispatchRequest(
        uid("req", 8_604),
        space.spaceUid,
        space.defaultThreadUid,
        [target.participantUid],
        "router-intelligence-dispatch",
      ),
    );
    expect(dispatchRoute.response.result.case === "error"
      ? dispatchRoute.response.result.value
      : undefined).toBeUndefined();
    const dispatch = anyUnpack(successPayload(
      dispatchRoute,
    ), CreateDispatchResponseSchema)!.dispatch!;
    const turnUid = dispatch.targets[0]!.turnUid;
    repository.startIntelligenceAgentTurn(
      create(AgentSessionSchema, {
        agentSessionUid: uid("ags", 8_605),
        agentUid: target.agentUid!,
        participantUid: target.participantUid,
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        harnessRef: "apple.foundation-models",
        providerRef: "apple",
        modelRef: "apple.default",
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
        createdAt: timestamp(),
        updatedAt: timestamp(),
      }),
      turnUid,
      executionFor(
        dispatch.dispatchUid,
        dispatch.inputTurnUid,
        turnUid,
      ).context,
      1n,
      FIXED_DATE,
    );
    const narrowed = tokenDraft(10n);
    narrowed.scope = budgetDraft.scope;
    const routed = connection.handleRequest(request(
      uid("req", 8_606),
      "spaces.v1.BudgetService.UpdateBudget",
      UpdateBudgetRequestSchema,
      create(UpdateBudgetRequestSchema, {
        budgetUid: budget.budgetUid,
        expectedRevisionCount: 1,
        budget: narrowed,
        idempotencyKey: "router-intelligence-replan",
      }),
    ));
    expect(anyUnpack(
      successPayload(routed),
      UpdateBudgetResponseSchema,
    )?.budget?.budget?.revisionCount).toBe(2);
    expect(order).toEqual([]);
    expect(routed.afterResponse).toBeDefined();
    order.push("response-handoff");
    routed.afterResponse!();
    expect(order).toEqual([
      "response-handoff",
      "intelligence-delivery",
    ]);
  } finally {
    repository.close();
    routing.repository.close();
  }
});
