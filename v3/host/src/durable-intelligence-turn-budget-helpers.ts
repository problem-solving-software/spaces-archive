import { clone, create, type MessageShape } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ContentPartSchema,
  DispatchUsageCapsSchema,
  MonetaryAmountSchema,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateBudgetRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { HostUsagePricingCatalog } from "./host-usage-pricing.ts";
import {
  BUDGET_UID,
  NOW,
  dispatchAdmission,
  executionFor,
  path,
  seed,
  timestamp,
  tokenDraft,
  rollingTokenDraft,
} from "./durable-budget-admission-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

export type IntelligenceBudgetLane = "intelligence" | "lease";

export interface IntelligenceBudgetScenario {
  value: DurableSpaceLedgerRepository;
  databasePath: string;
  dispatchUid: string;
  inputTurnUid: string;
  turnUid: string;
  context: ReturnType<typeof executionFor>["context"];
  session: MessageShape<typeof AgentSessionSchema>;
}

export const TOKEN_ONLY_BUDGET_UID =
  "bgt_00000000000070008000000000000002";

let nextFixtureUid = 8_300;

export function intelligenceBudgetSession(turnUid: string) {
  return create(AgentSessionSchema, {
    agentSessionUid: `ags_${turnUid}`,
    agentUid: "agt_one",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: "apple.foundation-models",
    providerRef: "apple",
    modelRef: "apple.default",
    providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
}

export function intelligenceBudgetPolicy(
  lane: IntelligenceBudgetLane,
  pricing?: HostUsagePricingCatalog,
) {
  const refs = lane === "intelligence"
    ? {
        harnessRef: "apple.foundation-models",
        providerRef: "apple",
        modelRef: "apple.default",
      }
    : {
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
      };
  const basis = pricing?.resolve({
    ...refs,
    currencyRef: "USD",
    issuedAt: timestamp(),
    expiresAt: timestamp(new Date(NOW.getTime() + 1_000)),
  });
  return {
    revisionSha256: new Uint8Array(32).fill(0x53),
    resolveTarget: () => ({
      ...refs,
      finiteReservationCaps: create(UsageCapsSchema, {
        maximumTokenCount: 80n,
        ...(basis === undefined
          ? {}
          : {
              maximumCost: create(MonetaryAmountSchema, {
                currencyRef: "USD",
                amountMicros: 80n,
              }),
            }),
      }),
      ...(basis === undefined
        ? {}
        : { pricingBasis: basis, validBefore: basis.validBefore }),
    }),
    allocateAggregate: ({
      requestedAggregateCaps,
      targets,
    }: {
      requestedAggregateCaps: MessageShape<typeof UsageCapsSchema>;
      targets: readonly { participant: { participantUid: string } }[];
    }) => targets.map(({ participant }) => ({
      participantUid: participant.participantUid,
      caps: clone(UsageCapsSchema, requestedAggregateCaps),
    })),
  };
}

export function intelligenceBudgetScenario(options: {
  key: string;
  databasePath?: string;
  lane?: IntelligenceBudgetLane;
  budgetCap?: bigint;
  aggregateCap?: bigint;
  pricing?: HostUsagePricingCatalog;
  usagePricingCatalog?: HostUsagePricingCatalog;
  omitUsagePricingCatalog?: boolean;
  warningThresholds?: number[];
  fixedWindowEndsAt?: Date;
  rollingWindowMs?: bigint;
  includeTokenOnlyBudget?: boolean;
}): IntelligenceBudgetScenario {
  const lane = options.lane ?? "intelligence";
  const budgetCap = options.budgetCap ?? 1_000n;
  const aggregateCap = options.aggregateCap ?? 50n;
  const databasePath = options.databasePath ?? path();
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    {
      budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy(lane, options.pricing),
      ...(options.omitUsagePricingCatalog === true
        ? {}
        : { usagePricingCatalog: options.usagePricingCatalog ?? options.pricing }),
    },
  );
  seed(value);
  const budget = options.rollingWindowMs === undefined
    ? tokenDraft(budgetCap)
    : rollingTokenDraft(budgetCap, options.rollingWindowMs);
  if (options.fixedWindowEndsAt !== undefined) {
    budget.window = create(BudgetWindowSchema, {
      kind: BudgetWindowKind.FIXED,
      startsAt: timestamp(new Date(NOW.getTime() - 1_000)),
      endsAt: timestamp(options.fixedWindowEndsAt),
    });
  }
  budget.scope!.providerRef = lane === "intelligence" ? "apple" : "provider.test";
  budget.scope!.modelRef = lane === "intelligence" ? "apple.default" : "model.test";
  budget.warningThresholdPercents = options.warningThresholds ?? [];
  if (options.pricing !== undefined) {
    budget.caps!.maximumCost = create(MonetaryAmountSchema, {
      currencyRef: "USD",
      amountMicros: budgetCap,
    });
  }
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget,
      idempotencyKey: `budget-${options.key}`,
    }),
    "prn_owner",
  );
  if (options.includeTokenOnlyBudget === true) {
    const tokenOnlyBudget = tokenDraft(budgetCap);
    tokenOnlyBudget.scope!.providerRef = lane === "intelligence"
      ? "apple"
      : "provider.test";
    tokenOnlyBudget.scope!.modelRef = lane === "intelligence"
      ? "apple.default"
      : "model.test";
    value.createBudget(
      TOKEN_ONLY_BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenOnlyBudget,
        idempotencyKey: `token-only-budget-${options.key}`,
      }),
      "prn_owner",
    );
  }
  const dispatchUid = `dsp_${options.key}`;
  const inputTurnUid = `trn_input_${options.key}`;
  const turnUid = `trn_target_${options.key}`;
  const admitted = dispatchAdmission(
    dispatchUid,
    inputTurnUid,
    turnUid,
    options.key,
  );
  const created = admitted.append.event.event;
  if (created.case !== "dispatchCreated") {
    throw new Error("invalid Dispatch fixture");
  }
  const aggregate = create(DispatchUsageCapsSchema, {
    aggregateCaps: create(UsageCapsSchema, {
      maximumTokenCount: aggregateCap,
      ...(options.pricing === undefined
        ? {}
        : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: "USD",
              amountMicros: aggregateCap,
            }),
          }),
    }),
  });
  created.value.dispatch!.requestedUsageCaps = aggregate;
  admitted.response.dispatch!.requestedUsageCaps = clone(
    DispatchUsageCapsSchema,
    aggregate,
  );
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: transportTestUid("ask", nextFixtureUid++),
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  return {
    value,
    databasePath,
    dispatchUid,
    inputTurnUid,
    turnUid,
    context: executionFor(dispatchUid, inputTurnUid, turnUid).context,
    session: intelligenceBudgetSession(turnUid),
  };
}

export function startIntelligenceBudgetScenario(
  scenario: IntelligenceBudgetScenario,
  generation = 1n,
  at = NOW,
): void {
  scenario.value.startIntelligenceAgentTurn(
    scenario.session,
    scenario.turnUid,
    scenario.context,
    generation,
    at,
  );
}

export function completeIntelligenceBudgetScenario(
  scenario: IntelligenceBudgetScenario,
  usage?: MessageShape<typeof TurnUsageSchema>,
): void {
  scenario.value.completeIntelligenceAgentTurn(
    scenario.turnUid,
    1n,
    create(ContentPartSchema, {
      part: { case: "text", value: { text: "answer" } },
    }),
    usage,
    NOW,
  );
}

export function intelligencePricingCatalog(
  rate = 1n,
  validityMs = 1_000,
): HostUsagePricingCatalog {
  return new HostUsagePricingCatalog({
    entries: [{
      harnessRef: "apple.foundation-models",
      providerRef: "apple",
      modelRef: "apple.default",
      currencyRef: "USD",
      validFrom: timestamp(new Date(NOW.getTime() - 1_000)),
      validBefore: timestamp(new Date(NOW.getTime() + validityMs)),
      uncachedPromptMicrosPerMillionTokens: rate,
      cachedPromptMicrosPerMillionTokens: rate,
      completionMicrosPerMillionTokens: rate,
      policyRef: "pricing.test/v1",
      policyRevisionSha256: new Uint8Array(32).fill(0x63),
    }, {
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      validFrom: timestamp(new Date(NOW.getTime() - 1_000)),
      validBefore: timestamp(new Date(NOW.getTime() + validityMs)),
      uncachedPromptMicrosPerMillionTokens: rate,
      cachedPromptMicrosPerMillionTokens: rate,
      completionMicrosPerMillionTokens: rate,
      policyRef: "pricing.test/v1",
      policyRevisionSha256: new Uint8Array(32).fill(0x63),
    }],
  });
}
