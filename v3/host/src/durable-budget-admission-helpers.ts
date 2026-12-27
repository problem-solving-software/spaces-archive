import {
  afterEach,
} from "bun:test";

import {
  clone,
  create,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  createHash,
} from "node:crypto";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  ContentPartSchema,
  AskKind,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  MonetaryAmountSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionObligationsSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnAskIntentSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  RequestAgentTurnAskRequestSchema,
  WorkerLeaseExchangeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";


import {
  transportTestUid,
} from "./transport-test-fixture.ts";

export const NOW = new Date("2026-07-18T12:00:00.000Z");

export const BUDGET_UID = "bgt_00000000000070008000000000000001";

export const directories: string[] = [];

export function path(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-budget-"));
  directories.push(directory);
  return join(directory, "host.sqlite3");
}

export function timestamp(date = NOW) {
  const milliseconds = date.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function teardownProof(generation: bigint, digest: Uint8Array): Uint8Array {
  const proof = new Uint8Array(40);
  new DataView(proof.buffer).setBigUint64(0, generation, false);
  proof.set(digest, 8);
  return proof;
}

export function deferredValue<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accepted, rejected) => {
    resolve = accepted;
    reject = rejected;
  });
  return { promise, resolve, reject };
}

export function workerExchangeRequest(
  request: MessageShape<typeof WorkerLeaseExchangeRequestSchema>["request"],
): Uint8Array {
  return canonicalProtoBytes(
    WorkerLeaseExchangeRequestSchema,
    create(WorkerLeaseExchangeRequestSchema, { request }),
  );
}

export function prepareWaitingAgentTurnAsk(
  value: DurableSpaceLedgerRepository,
  lease: MessageShape<typeof ExecutionLeaseSchema>,
  workerGeneration: bigint,
  askUid: string,
  keyPrefix: string,
) {
  value.raiseAgentTurnAsk({
    askUid,
    workerGeneration,
    request: create(RequestAgentTurnAskRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      acknowledgedProgressSeq: 0n,
      intent: create(AgentTurnAskIntentSchema, {
        kind: AskKind.QUESTION,
        prompt: "Choose the safe cutoff path",
        allowsFreeText: true,
      }),
      idempotencyKey: `${keyPrefix}-worker-request`,
    }),
  });
  const answerRequest = create(AnswerAskRequestSchema, {
    askUid,
    text: "Prepared public answer",
    idempotencyKey: `${keyPrefix}-public-answer`,
  });
  const actor = {
    sessionUid: `${keyPrefix}-session`,
    principalUid: "prn_owner",
    participantUid: "prt_owner",
  };
  const claim = value.prepareAgentTurnAskAnswer(answerRequest, actor);
  if (claim.case !== "owned") {
    throw new Error("expected the public answer source to own preparation");
  }
  return {
    askUid,
    answerRequest,
    actor,
    deliverySha256:
      claim.prepared.response.preparedResolution!.deliverySha256,
  };
}

export function repository(databasePath = path(), now = NOW) {
  return new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(now.getTime()),
  );
}

export function blockedWorkScenario(databasePath: string, uidBase: number) {
  const policy = {
    revisionSha256: new Uint8Array(32).fill(0x45),
    resolveTarget: () => ({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      finiteReservationCaps: create(UsageCapsSchema, {
        maximumTokenCount: 80n,
      }),
    }),
  };
  const authority = {
    revisionSha256: new Uint8Array(32).fill(0x46),
    authorize: () => ({
      authorityBindingSha256: new Uint8Array(32).fill(0x47),
    }),
  };
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    {
      budgetAdmissionRuntimePolicy: policy,
      workDispatchAuthorityPolicy: authority,
    },
  );
  const spaceUid = transportTestUid("spc", uidBase);
  const threadUid = transportTestUid("thr", uidBase + 1);
  const ownerParticipantUid = transportTestUid("prt", uidBase + 2);
  const ownerPrincipalUid = transportTestUid("pri", uidBase + 3);
  const targetParticipantUid = transportTestUid("prt", uidBase + 4);
  const controllerParticipantUid = transportTestUid("prt", uidBase + 5);
  const workItemUid = transportTestUid("wrk", uidBase + 6);
  const workAttemptUid = transportTestUid("run", uidBase + 7);
  const dispatchUid = transportTestUid("dsp", uidBase + 8);
  const inputTurnUid = transportTestUid("trn", uidBase + 9);
  const targetTurnUid = transportTestUid("trn", uidBase + 10);
  const askUid = transportTestUid("ask", uidBase + 11);
  const owner = create(ParticipantSchema, {
    participantUid: ownerParticipantUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: ownerPrincipalUid,
    createdAt: timestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Work",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: ownerParticipantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  value.createSpace({
    space: create(SpaceSchema, {
      spaceUid,
      name: "Work",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: ownerParticipantUid,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    }),
    creator: owner,
    defaultThread: thread,
    emittedAt: NOW,
  });
  value.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: targetParticipantUid,
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Worker",
    agentUid: transportTestUid("agt", uidBase + 12),
    principalUid: transportTestUid("pri", uidBase + 13),
    createdAt: timestamp(),
  }));
  value.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: controllerParticipantUid,
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Budget controller",
    agentUid: transportTestUid("agt", uidBase + 14),
    principalUid: transportTestUid("pri", uidBase + 15),
    createdAt: timestamp(),
  }));
  const workBudget = tokenDraft(10n);
  workBudget.scope!.container = { case: "spaceUid", value: spaceUid };
  workBudget.scope!.participantUid = targetParticipantUid;
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget: workBudget,
      idempotencyKey: "work-budget",
    }),
    ownerPrincipalUid,
  );
  const actor = {
    principalUid: ownerPrincipalUid,
    participantUid: ownerParticipantUid,
  };
  const item = value.createWorkItemFoundationIdempotent(
    create(CreateWorkItemRequestSchema, {
      idempotencyKey: "work-create",
      workItem: {
        spaceUid,
        threadUid,
        title: "Budgeted work",
        promptParts: [create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: "Run safely." }),
          },
        })],
        targetParticipantUids: [targetParticipantUid],
        mode: WorkMode.MANUAL,
      },
    }),
    workItemUid,
    actor,
    actor,
    NOW,
  ).response.workItem!;
  value.beginInitialWorkAttemptFoundationIdempotent(
    create(StartWorkItemRequestSchema, {
      workItemUid,
      expectedRevisionCount: item.revisionCount,
      idempotencyKey: "work-start",
    }),
    workAttemptUid,
    actor,
    NOW,
  );
  const boardBeforeBinding = value.boardStreamBoundary(spaceUid).lastSequence;
  const bound = value.bindPendingWorkAttemptDispatchIdempotent(
    workAttemptUid,
    {
      dispatchUid,
      inputTurnUid,
      targetTurnUids: [targetTurnUid],
      budgetAskUid: askUid,
      budgetControllerParticipantUid: controllerParticipantUid,
    },
    actor,
  );
  return {
    value,
    policy,
    authority,
    actor,
    spaceUid,
    workItemUid,
    workAttemptUid,
    dispatchUid,
    askUid,
    bound,
    boardBeforeBinding,
  };
}

export function seed(value: DurableSpaceLedgerRepository): void {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: "prn_owner",
    createdAt: timestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid: "thr_main",
    spaceUid: "spc_alpha",
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  const space = create(SpaceSchema, {
    spaceUid: "spc_alpha",
    name: "Alpha",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: thread.threadUid,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  value.createSpace({
    space,
    creator: owner,
    defaultThread: thread,
    emittedAt: NOW,
  });
  value.admitParticipant(
    space.spaceUid,
    create(ParticipantSchema, {
      participantUid: "prt_agent",
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Agent",
      agentUid: "agt_one",
      principalUid: "prn_agent",
      createdAt: timestamp(),
    }),
  );
  value.admitParticipant(
    space.spaceUid,
    create(ParticipantSchema, {
      participantUid: "prt_budget_controller",
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget Controller",
      agentUid: "agt_budget_controller",
      principalUid: "prn_budget_controller",
      createdAt: timestamp(),
    }),
  );
  value.admitParticipant(
    space.spaceUid,
    create(ParticipantSchema, {
      participantUid: "prt_agent_two",
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Agent Two",
      agentUid: "agt_two",
      principalUid: "prn_agent_two",
      createdAt: timestamp(),
    }),
  );
}

export function seedBeta(value: DurableSpaceLedgerRepository): void {
  const owner = create(ParticipantSchema, {
    participantUid: "prt_beta_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Beta Owner",
    principalUid: "prn_owner",
    createdAt: timestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid: "thr_beta",
    spaceUid: "spc_beta",
    title: "Beta",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: owner.participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  value.createSpace({
    space: create(SpaceSchema, {
      spaceUid: "spc_beta",
      name: "Beta",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: thread.threadUid,
      createdByParticipantUid: owner.participantUid,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    }),
    creator: owner,
    defaultThread: thread,
    emittedAt: NOW,
  });
}

export function draft(name = "Monthly agent budget") {
  return create(BudgetDraftSchema, {
    displayName: name,
    scope: create(BudgetScopeSchema, {
      container: { case: "spaceUid", value: "spc_alpha" },
      participantUid: "prt_agent",
      providerRef: "provider.test",
      modelRef: "model.test",
    }),
    window: create(BudgetWindowSchema, {
      kind: BudgetWindowKind.UTC_MONTH,
    }),
    caps: create(UsageCapsSchema, {
      maximumTokenCount: 1_000n,
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 50_000n,
      }),
    }),
    warningThresholdPercents: [50, 80],
  });
}

export function createRequest(key = "create-budget") {
  return create(CreateBudgetRequestSchema, {
    budget: draft(),
    idempotencyKey: key,
  });
}

export function tokenDraft(maximumTokenCount: bigint) {
  const value = draft("Token budget");
  value.caps = create(UsageCapsSchema, { maximumTokenCount });
  value.warningThresholdPercents = [];
  return value;
}

export function rollingTokenDraft(
  maximumTokenCount: bigint,
  rollingWindowMs = 1_000n,
) {
  const value = tokenDraft(maximumTokenCount);
  value.window = create(BudgetWindowSchema, {
    kind: BudgetWindowKind.ROLLING,
    rollingWindowMs,
  });
  return value;
}

export function dispatchAdmission(
  dispatchUid: string,
  inputTurnUid: string,
  targetTurnUid: string,
  idempotencyKey: string,
) {
  const createdAt = timestamp();
  const inputTurn = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: "prt_owner",
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: {
        case: "text",
        value: create(TextPartSchema, { text: idempotencyKey }),
      },
    })],
    createdAt,
    completedAt: clone(TimestampSchema, createdAt),
  });
  const targetTurn = create(TurnSchema, {
    turnUid: targetTurnUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: "prt_agent",
    dispatchUid,
    rootTurnUid: inputTurnUid,
    replyToTurnUid: inputTurnUid,
    status: TurnStatus.QUEUED,
    createdAt: clone(TimestampSchema, createdAt),
  });
  const target = create(DispatchTargetSchema, {
    participantUid: targetTurn.participantUid,
    turnUid: targetTurn.turnUid,
    turnStatus: TurnStatus.QUEUED,
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    inputTurnUid,
    status: DispatchStatus.RUNNING,
    targets: [target],
    createdAt: clone(TimestampSchema, createdAt),
  });
  const request = create(CreateDispatchRequestSchema, {
    spaceUid: dispatch.spaceUid,
    threadUid: dispatch.threadUid,
    targetParticipantUids: [target.participantUid],
    parts: inputTurn.parts.map((part) => clone(ContentPartSchema, part)),
    idempotencyKey,
  });
  return {
    request,
    append: {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "dispatchCreated" as const,
          value: create(DispatchCreatedSchema, {
            dispatch,
            inputTurn,
            targetTurns: [targetTurn],
          }),
        },
      }),
      participantUid: "prt_owner",
      emittedAt: NOW,
    },
    response: create(CreateDispatchResponseSchema, { dispatch }),
    idempotency: {
      principalUid: "prn_owner",
      method: "spaces.v1.ConversationService.CreateDispatch",
      key: idempotencyKey,
      requestBytes: canonicalProtoBytes(CreateDispatchRequestSchema, request),
    },
  };
}

export function executionFor(
  dispatchUid: string,
  inputTurnUid: string,
  targetTurnUid: string,
) {
  const context = create(MaterializedExecutionContextSchema, {
    inputTurnUid,
    turns: [create(MaterializedTurnSchema, {
      turnUid: inputTurnUid,
      participantUid: "prt_owner",
      threadUid: "thr_main",
      spaceUid: "spc_alpha",
      contentParts: [create(MaterializedContentPartSchema, {
        partIndex: 0,
        part: create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: "cost-admission" }),
          },
        }),
      })],
    })],
  });
  const manifest = create(ContextManifestSchema, {
    turnUids: [inputTurnUid],
  });
  manifest.canonicalSha256 = createHash("sha256")
    .update(canonicalProtoBytes(ContextManifestSchema, manifest))
    .digest();
  const authority = create(ExecutionAuthoritySchema, {
    resources: create(ResourceAuthoritySchema, {
      maximumContextBytes: 4_096n,
      maximumTokenCount: 100n,
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 100n,
      }),
    }),
    obligations: create(ExecutionObligationsSchema, { reportUsage: true }),
  });
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid: "exl_budget",
    workerRef: "worker.test",
    principalUid: "prn_agent",
    participantUid: "prt_agent",
    agentSessionUid: "ags_budget",
    dispatchUid,
    turnUid: targetTurnUid,
    contextManifestSha256: manifest.canonicalSha256,
    nonce: new Uint8Array(32).fill(1),
    issuedAt: timestamp(NOW),
    expiresAt: timestamp(new Date(NOW.getTime() + 60 * 60 * 1_000)),
    hostSignature: new Uint8Array(64).fill(5),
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
    agentSessionUid: "ags_budget",
    agentUid: "agt_one",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: AgentSessionState.READY,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  return { lease, session, context };
}

export function prepareCapInvalidatedLease(
  databasePath: string,
  allocateWorkerGeneration = false,
) {
  const policy = {
    revisionSha256: new Uint8Array(32).fill(15),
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
  seed(value);
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget: tokenDraft(100n),
      idempotencyKey: "replacement-budget",
    }),
    "prn_owner",
  );
  const admitted = dispatchAdmission(
    "dsp_replacement",
    "trn_input_replacement",
    "trn_target_replacement",
    "cost-admission",
  );
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: "ask_00000000000070008000000000000015",
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  const execution = executionFor(
    "dsp_replacement",
    "trn_input_replacement",
    "trn_target_replacement",
  );
  execution.lease.authority!.resources!.maximumTokenCount = 80n;
  execution.lease.authority!.resources!.maximumCost = undefined;
  execution.lease.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(
      ExecutionAuthoritySchema,
      execution.lease.authority!,
    ))
    .digest();
  value.issueAgentTurnExecutionLease(
    execution.lease,
    execution.session,
    execution.context,
  );
  if (allocateWorkerGeneration) {
    value.allocateExecutionLeaseWorkerGeneration(
      execution.lease.executionLeaseUid,
    );
  }
  value.updateBudget(
    create(UpdateBudgetRequestSchema, {
      budgetUid: BUDGET_UID,
      budget: tokenDraft(50n),
      expectedRevisionCount: 1,
      idempotencyKey: "replacement-cap-replan",
    }),
    "prn_owner",
  );
  const replacement = clone(ExecutionLeaseSchema, execution.lease);
  replacement.executionLeaseUid = "exl_budget_replacement";
  replacement.nonce = new Uint8Array(32).fill(15);
  replacement.hostSignature = new Uint8Array(64).fill(16);
  replacement.predecessorExecutionLeaseUid =
    execution.lease.executionLeaseUid;
  replacement.authority!.resources!.maximumTokenCount = 50n;
  replacement.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(
      ExecutionAuthoritySchema,
      replacement.authority!,
    ))
    .digest();
  return { value, policy, execution, replacement };
}

export function prepareConsumedBelowSpendLease(
  databasePath: string,
  maximumTokenCount: bigint,
) {
  const policy = {
    revisionSha256: new Uint8Array(32).fill(30),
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
  seed(value);
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget: tokenDraft(100n),
      idempotencyKey: "below-spend-budget",
    }),
    "prn_owner",
  );
  const admitted = dispatchAdmission(
    "dsp_below_spend",
    "trn_input_below_spend",
    "trn_target_below_spend",
    "cost-admission",
  );
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: "ask_00000000000070008000000000000030",
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  const execution = executionFor(
    "dsp_below_spend",
    "trn_input_below_spend",
    "trn_target_below_spend",
  );
  execution.lease.authority!.resources!.maximumTokenCount =
    maximumTokenCount;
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
    "spaces.test.below-spend-state.v1";
  value.issueAgentTurnExecutionLease(
    execution.lease,
    execution.session,
    execution.context,
  );
  const workerGeneration = value.allocateExecutionLeaseWorkerGeneration(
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
      providerSessionRef: "provider-session-below-spend",
      providerSessionPersistence:
        AgentProviderSessionPersistence.PERSISTENT,
      idempotencyKey: "bind-below-spend-session",
    }),
  );
  value.bindAgentTurnProvider(
    create(BindAgentTurnProviderRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      providerTurnRef: "provider-turn-below-spend",
      idempotencyKey: "bind-below-spend-turn",
    }),
  );
  value.reportAgentTurnLeaseUsage(
    execution.lease.workerRef,
    create(ReportUsageRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      leaseCumulativeUsage: create(TurnUsageSchema, {
        promptTokenCount: 60n,
      }),
      sourceEvidenceSha256: new Uint8Array(32).fill(31),
      idempotencyKey: "below-spend-usage-60",
    }),
  );
  return { value, policy, execution, workerGeneration };
}

export function prepareConsumedBelowSpendCostLease(databasePath: string) {
  const catalog = new HostUsagePricingCatalog({
    entries: [{
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      validFrom: timestamp(new Date(NOW.getTime() - 86_400_000)),
      validBefore: timestamp(new Date(NOW.getTime() + 86_400_000)),
      uncachedPromptMicrosPerMillionTokens: 1_000_000n,
      cachedPromptMicrosPerMillionTokens: 1_000_000n,
      completionMicrosPerMillionTokens: 1_000_000n,
      policyRef: "pricing.below-spend/v1",
      policyRevisionSha256: new Uint8Array(32).fill(35),
    }],
  });
  const basis = catalog.resolve({
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    currencyRef: "USD",
    issuedAt: timestamp(NOW),
    expiresAt: timestamp(new Date(NOW.getTime() + 60 * 60 * 1_000)),
  })!;
  const policy = {
    revisionSha256: new Uint8Array(32).fill(35),
    resolveTarget: () => ({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      finiteReservationCaps: create(UsageCapsSchema, {
        maximumCost: create(MonetaryAmountSchema, {
          currencyRef: "USD",
          amountMicros: 80n,
        }),
      }),
      pricingBasis: basis,
      validBefore: basis.validBefore,
    }),
  };
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    {
      budgetAdmissionRuntimePolicy: policy,
      usagePricingCatalog: catalog,
    },
  );
  seed(value);
  const budget = draft("Below-spend cost budget");
  budget.caps = create(UsageCapsSchema, {
    maximumCost: create(MonetaryAmountSchema, {
      currencyRef: "USD",
      amountMicros: 100n,
    }),
  });
  budget.warningThresholdPercents = [];
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget,
      idempotencyKey: "below-spend-cost-budget",
    }),
    "prn_owner",
  );
  const admitted = dispatchAdmission(
    "dsp_below_spend_cost",
    "trn_input_below_spend_cost",
    "trn_target_below_spend_cost",
    "cost-admission",
  );
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: "ask_00000000000070008000000000000035",
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  const execution = executionFor(
    "dsp_below_spend_cost",
    "trn_input_below_spend_cost",
    "trn_target_below_spend_cost",
  );
  execution.lease.authority!.resources!.maximumTokenCount = undefined;
  execution.lease.authority!.resources!.maximumCost =
    create(MonetaryAmountSchema, {
      currencyRef: "USD",
      amountMicros: 65n,
    });
  execution.lease.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(
      ExecutionAuthoritySchema,
      execution.lease.authority!,
    ))
    .digest();
  execution.session.providerSessionPersistence =
    AgentProviderSessionPersistence.PERSISTENT;
  execution.session.providerStateRef =
    "spaces.test.below-spend-cost-state.v1";
  value.issueAgentTurnExecutionLease(
    execution.lease,
    execution.session,
    execution.context,
  );
  const workerGeneration = value.allocateExecutionLeaseWorkerGeneration(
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
      providerSessionRef: "provider-session-below-spend-cost",
      providerSessionPersistence:
        AgentProviderSessionPersistence.PERSISTENT,
      idempotencyKey: "bind-below-spend-cost-session",
    }),
  );
  value.bindAgentTurnProvider(
    create(BindAgentTurnProviderRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      providerTurnRef: "provider-turn-below-spend-cost",
      idempotencyKey: "bind-below-spend-cost-turn",
    }),
  );
  value.reportAgentTurnLeaseUsage(
    execution.lease.workerRef,
    create(ReportUsageRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      leaseCumulativeUsage: create(TurnUsageSchema, {
        promptTokenCount: 60n,
      }),
      sourceEvidenceSha256: new Uint8Array(32).fill(36),
      idempotencyKey: "below-spend-cost-usage-60",
    }),
  );
  return {
    value,
    policy,
    catalog,
    execution,
    workerGeneration,
    budget,
  };
}

export function decodeUint64(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
  fromBinary,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  createHash,
} from "node:crypto";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  ContentPartSchema,
  AskKind,
  AskState,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  DispatchUsageCapsSchema,
  MonetaryAmountSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TargetUsageCapsSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  WorkAttemptState,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  ArchiveBudgetRequestSchema,
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnCompletionSchema,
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
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AgentTurnAskIntentSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  AgentTurnProviderBindingSchema,
  RecordAgentTurnProviderUsageRequestSchema,
  RequestAgentTurnAskRequestSchema,
  RevokeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  DurableAskAlreadyResolvedError,
  DurableBudgetCapacityError,
  DurableBudgetConsumedControlUnavailableError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";
export {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
export {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
export {
  ProviderUsageEvidenceValidatorRegistry,
} from "./provider-usage-evidence.ts";
export {
  HostProviderUsageReconciliationService,
} from "./provider-usage-reconciliation-service.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
