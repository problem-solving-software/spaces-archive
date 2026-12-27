import {
  afterEach,
} from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import {
  tmpdir,
} from "node:os";
import {
  join,
} from "node:path";
import {
  createHash,
} from "node:crypto";
import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  SpaceLedgerEvent,
  Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerCommitMode,
  AskKind,
  AskSchema,
  AskState,
  BudgetDetailSchema,
  BudgetExceededSchema,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  ThreadUpdatedSchema,
  TurnCompletedSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnStatus,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";

import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  CommandSpecSchema,
  VerificationContractSchema,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";

import {
  ArtifactKind,
  ArtifactSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  type DurableGrantPromptCapabilityPolicy,
  DurableSpaceLedgerRepository,
  grantPromptPolicyRevisionSha256,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";

import {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";

export const FIXED_DATE = new Date("2026-07-14T12:00:00.000Z");

export const temporaryDirectories: string[] = [];

export function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-ledger-"));
  temporaryDirectories.push(directory);
  return join(directory, "host.sqlite3");
}

export function tamperImmutableRow(
  path: string,
  triggerName: string,
  updateSql: string,
): void {
  if (!/^[a-z0-9_]+$/.test(triggerName)) {
    throw new Error("invalid test trigger name");
  }
  const database = new Database(path, { strict: true });
  try {
    const trigger = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?",
    ).get(triggerName) as { sql: string } | null;
    if (trigger === null) throw new Error(`missing trigger ${triggerName}`);
    database.exec(`DROP TRIGGER ${triggerName}`);
    database.exec(updateSql);
    database.exec(trigger.sql);
  } finally {
    database.close(false);
  }
}

export function timestamp(offset = 0n) {
  return create(TimestampSchema, {
    seconds: 1_752_494_400n + offset,
  });
}

export function foundation() {
  return foundationFor("spc_alpha", "thr_main", "Alpha");
}

export function foundationFor(spaceUid: string, threadUid: string, name: string) {
  const creator = create(ParticipantSchema, {
    participantUid: "prt_owner",
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid: "pri_00000000000070008000000000000001",
    createdAt: timestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Main",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: creator.participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  const space = create(SpaceSchema, {
    spaceUid,
    name,
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: thread.threadUid,
    createdByParticipantUid: creator.participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  return { creator, thread, space };
}

export function open(path = databasePath()) {
  return new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
}

export function createFoundation(repository: DurableSpaceLedgerRepository) {
  const values = foundation();
  const envelope = repository.createSpace({
    ...values,
    defaultThread: values.thread,
    emittedAt: FIXED_DATE,
  });
  return { ...values, envelope };
}

export function createTypedWorkFoundation(
  repository: DurableSpaceLedgerRepository,
  offset = 700,
) {
  const principalUid = transportTestUid("pri", offset);
  const participantUid = transportTestUid("prt", offset + 1);
  const targetParticipantUid = transportTestUid("prt", offset + 2);
  const spaceUid = transportTestUid("spc", offset + 3);
  const threadUid = transportTestUid("thr", offset + 4);
  const creator = create(ParticipantSchema, {
    participantUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    principalUid,
    createdAt: timestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Work",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  const space = create(SpaceSchema, {
    spaceUid,
    name: "Work",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: threadUid,
    createdByParticipantUid: participantUid,
    createdAt: timestamp(),
    updatedAt: timestamp(),
  });
  repository.createSpace({
    space,
    defaultThread: thread,
    creator,
    emittedAt: FIXED_DATE,
  });
  repository.admitParticipant(
    spaceUid,
    create(ParticipantSchema, {
      participantUid: targetParticipantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Worker",
      principalUid: transportTestUid("pri", offset + 5),
      agentUid: transportTestUid("agt", offset + 6),
      createdAt: timestamp(1n),
    }),
  );
  return {
    principalUid,
    participantUid,
    targetParticipantUid,
    spaceUid,
    threadUid,
  };
}

export function manualWorkRequest(
  foundation: ReturnType<typeof createTypedWorkFoundation>,
  key = transportTestUid("idem", 710),
) {
  return create(CreateWorkItemRequestSchema, {
    idempotencyKey: key,
    workItem: {
      spaceUid: foundation.spaceUid,
      threadUid: foundation.threadUid,
      title: "Ship the durable board",
      promptParts: [
        create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: "Implement and verify." }),
          },
        }),
      ],
      targetParticipantUids: [foundation.targetParticipantUid],
      mode: WorkMode.MANUAL,
    },
  });
}

export function workGrantAuthority(localOwnerPrincipalUid: string) {
  return {
    localOwnerPrincipalUid,
    securityProfile: create(SecurityProfileSchema, {
      profileRef: "sandboxed",
      displayName: "Sandboxed",
      sandboxRequired: true,
    }),
    capabilityRegistry: [{
      capability: "profile.work/1",
      grantable: true,
      levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE],
      scopeKinds: ["hostWide", "spaceUid"] as const,
      defaultDecision: GrantDecision.DENY as const,
    }],
  };
}

export function workGrantPromptPolicy(
  overrides: Partial<DurableGrantPromptCapabilityPolicy> = {},
) {
  const capabilities: DurableGrantPromptCapabilityPolicy[] = [{
    capability: "profile.work/1",
    description: "Run this manual Work item",
    timeoutMs: 86_400_000,
    defaultValidForMs: 900_000,
    maximumValidForMs: 86_400_000,
    userPresenceRequiredLevelsByChoice: {
      allow_always: [GrantLevel.EXECUTE],
      deny_always: [GrantLevel.EXECUTE],
    },
    ...overrides,
  }];
  return {
    capabilities,
    revisionSha256: grantPromptPolicyRevisionSha256(capabilities),
  };
}

export function principalAuthorizationChange(input: {
  seq: number;
  hostUid: string;
  principalUid: string;
  localOwner?: boolean;
  disabledAt?: Date;
  previousDigestSha256?: Uint8Array;
  kind?: PrincipalKind;
}): PrincipalAuthorizationChange {
  const principal = create(PrincipalSchema, {
    principalUid: input.principalUid,
    kind: input.kind ??
      (input.localOwner ? PrincipalKind.HUMAN : PrincipalKind.HOSTED_AGENT),
    displayName: input.localOwner ? "Owner" : "Worker",
    localOwner: input.localOwner ?? false,
    disabledAt: input.disabledAt === undefined
      ? undefined
      : create(TimestampSchema, {
        seconds: BigInt(Math.floor(input.disabledAt.getTime() / 1_000)),
        nanos: (input.disabledAt.getTime() % 1_000) * 1_000_000,
      }),
  });
  const unsigned = {
    seq: input.seq,
    hostUid: input.hostUid,
    principalUid: input.principalUid,
    principal,
    localOwner: input.localOwner ?? false,
    disabledAt: input.disabledAt,
    kind: input.disabledAt === undefined ? "created" as const : "disabled" as const,
    previousDigestSha256:
      input.previousDigestSha256 ?? new Uint8Array(32),
    committedAt: new Date(FIXED_DATE.getTime() + input.seq),
  };
  return {
    ...unsigned,
    rowDigestSha256: principalAuthorizationChangeDigestSha256(unsigned),
  };
}

export function createExplicitWorkPromptFixture(
  offset: number,
  mode: "actorPrompt" | "executionPrompt" = "actorPrompt",
  requireUserPresence = false,
  workMode = WorkMode.MANUAL,
) {
  const path = databasePath();
  const hostUid = transportTestUid("host", offset);
  const ownerPrincipalUid = transportTestUid("pri", offset + 1);
  const ownerParticipantUid = transportTestUid("prt", offset + 2);
  const actorPrincipalUid = transportTestUid("pri", offset + 10);
  const executionPrincipalUid = transportTestUid("pri", offset + 20);
  const executionParticipantUid = transportTestUid("prt", offset + 21);
  const authority = {
    ...workGrantAuthority(ownerPrincipalUid),
    capabilityRegistry: [
      ...workGrantAuthority(ownerPrincipalUid).capabilityRegistry,
      {
        capability: "core.grants/1",
        grantable: true,
        levels: [GrantLevel.WRITE],
        scopeKinds: ["hostWide"] as const,
        defaultDecision: GrantDecision.DENY as const,
      },
    ],
  };
  const policyCapabilities = [
    ...workGrantPromptPolicy({
      userPresenceRequiredLevelsByChoice: requireUserPresence
        ? {
          allow_always: [GrantLevel.EXECUTE],
        }
        : {},
    }).capabilities,
    {
      capability: "core.grants/1",
      description: "Manage grants",
      timeoutMs: 86_400_000,
      defaultValidForMs: 900_000,
      maximumValidForMs: 86_400_000,
      userPresenceRequiredLevelsByChoice: {},
    },
  ];
  const policy = {
    capabilities: policyCapabilities,
    revisionSha256: grantPromptPolicyRevisionSha256(policyCapabilities),
  };
  const repository = new DurableSpaceLedgerRepository(
    path,
    () => FIXED_DATE,
    {
      grantEvaluatorAuthority: authority,
      grantPromptPolicy: policy,
    },
  );
  const owner = principalAuthorizationChange({
    seq: 1,
    hostUid,
    principalUid: ownerPrincipalUid,
    localOwner: true,
  });
  const actorPrincipal = principalAuthorizationChange({
    seq: 2,
    hostUid,
    principalUid: actorPrincipalUid,
    kind: PrincipalKind.HUMAN,
    previousDigestSha256: owner.rowDigestSha256,
  });
  const executionPrincipal = mode === "executionPrompt"
    ? principalAuthorizationChange({
      seq: 3,
      hostUid,
      principalUid: executionPrincipalUid,
      kind: PrincipalKind.HUMAN,
      previousDigestSha256: actorPrincipal.rowDigestSha256,
    })
    : undefined;
  repository.activatePrincipalAuthorizationMirror(
    repository.applyPrincipalAuthorizationChanges([
      owner,
      actorPrincipal,
      ...(executionPrincipal === undefined ? [] : [executionPrincipal]),
    ])!,
  );
  const foundation = createTypedWorkFoundation(repository, offset + 10);
  if (foundation.principalUid !== actorPrincipalUid) {
    throw new Error("prompt fixture actor UID offsets diverged");
  }
  repository.admitParticipant(
    foundation.spaceUid,
    create(ParticipantSchema, {
      participantUid: ownerParticipantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Owner",
      principalUid: ownerPrincipalUid,
      createdAt: timestamp(),
    }),
  );
  const actor = {
    principalUid: actorPrincipalUid,
    participantUid: foundation.participantUid,
  };
  const ownerActor = {
    principalUid: ownerPrincipalUid,
    participantUid: ownerParticipantUid,
  };
  const executionActor = mode === "executionPrompt"
    ? {
      principalUid: executionPrincipalUid,
      participantUid: executionParticipantUid,
    }
    : actor;
  if (mode === "executionPrompt") {
    repository.admitParticipant(
      foundation.spaceUid,
      create(ParticipantSchema, {
        participantUid: executionParticipantUid,
        kind: ParticipantKind.HUMAN,
        displayName: "Execution identity",
        principalUid: executionPrincipalUid,
        createdAt: timestamp(),
      }),
    );
  }
  repository.createGrantIdempotent(
    create(CreateGrantRequestSchema, {
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      decision: mode === "actorPrompt"
        ? GrantDecision.PROMPT
        : GrantDecision.ALLOW,
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      scope: create(GrantScopeSchema, {
        scope: { case: "spaceUid", value: foundation.spaceUid },
      }),
      reason: "Work prompt test",
      idempotencyKey: transportTestUid("idem", offset + 30),
    }),
    transportTestUid("grt", offset + 31),
    ownerActor,
    FIXED_DATE,
  );
  if (mode === "executionPrompt") {
    repository.createGrantIdempotent(
      create(CreateGrantRequestSchema, {
        capability: "profile.work/1",
        level: GrantLevel.EXECUTE,
        decision: GrantDecision.PROMPT,
        principalUid: executionActor.principalUid,
        participantUid: executionActor.participantUid,
        scope: create(GrantScopeSchema, {
          scope: { case: "spaceUid", value: foundation.spaceUid },
        }),
        reason: "Execution Work prompt test",
        idempotencyKey: transportTestUid("idem", offset + 40),
      }),
      transportTestUid("grt", offset + 41),
      ownerActor,
      FIXED_DATE,
    );
  }
  const createRequest = manualWorkRequest(
    foundation,
    transportTestUid("idem", offset + 32),
  );
  createRequest.workItem!.mode = workMode;
  const item = repository.createWorkItemFoundationIdempotent(
    createRequest,
    transportTestUid("wrk", offset + 33),
    mode === "executionPrompt" ? executionActor : actor,
    mode === "executionPrompt" ? executionActor : actor,
    FIXED_DATE,
  ).response.workItem!;
  const request = create(StartWorkItemRequestSchema, {
    workItemUid: item.workItemUid,
    idempotencyKey: transportTestUid("idem", offset + 34),
    expectedRevisionCount: item.revisionCount,
  });
  return {
    path,
    hostUid,
    repository,
    authority,
    policy,
    actor,
    ownerActor,
    foundation,
    item,
    request,
    candidateAttemptUid: transportTestUid("run", offset + 35),
    candidateAskUid: transportTestUid("ask", offset + 36),
    challengeNonce: new Uint8Array(32).fill(offset & 0xff),
  };
}

export function createPendingManualWorkScenario(
  path: string,
  offset: number,
  clock: () => Date = () => FIXED_DATE,
  withVerification = false,
) {
  const authorityPolicy = {
    revisionSha256: new Uint8Array(32).fill(0x58),
    authorize() {
      return {
        authorityBindingSha256: new Uint8Array(32).fill(0xb8),
      };
    },
  };
  const repository = new DurableSpaceLedgerRepository(
    path,
    clock,
    { workDispatchAuthorityPolicy: authorityPolicy },
  );
  const values = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: values.principalUid,
    participantUid: values.participantUid,
  };
  const request = manualWorkRequest(values, transportTestUid("idem", offset + 10));
  if (withVerification) {
    request.workItem!.verification = create(VerificationContractSchema, {
      commands: [create(CommandSpecSchema, {
        command: "exit 1",
        workingDirectoryPath: "/tmp",
        timeoutMs: 1_000n,
      })],
    });
  }
  const workItem = repository.createWorkItemFoundationIdempotent(
    request,
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  const workAttemptUid = transportTestUid("run", offset + 12);
  repository.beginInitialWorkAttemptFoundationIdempotent(
    create(StartWorkItemRequestSchema, {
      workItemUid: workItem.workItemUid,
      idempotencyKey: transportTestUid("idem", offset + 13),
      expectedRevisionCount: 1n,
    }),
    workAttemptUid,
    actor,
    FIXED_DATE,
  );
  const allocation = {
    dispatchUid: transportTestUid("dsp", offset + 14),
    inputTurnUid: transportTestUid("trn", offset + 15),
    targetTurnUids: [transportTestUid("trn", offset + 16)],
  };
  return {
    repository,
    authorityPolicy,
    values,
    actor,
    workItemUid: workItem.workItemUid,
    workAttemptUid,
    allocation,
  };
}

export function createBoundManualWorkScenario(
  path: string,
  offset: number,
  clock: () => Date = () => FIXED_DATE,
  withVerification = false,
) {
  const scenario = createPendingManualWorkScenario(
    path,
    offset,
    clock,
    withVerification,
  );
  scenario.repository.bindPendingWorkAttemptDispatchIdempotent(
    scenario.workAttemptUid,
    scenario.allocation,
    scenario.actor,
  );
  return scenario;
}

export function completeBoundManualWorkDispatch(
  scenario: ReturnType<typeof createBoundManualWorkScenario>,
  completedAt: Date,
): void {
  const timestampValue = create(TimestampSchema, {
    seconds: BigInt(Math.floor(completedAt.getTime() / 1_000)),
    nanos: (completedAt.getTime() % 1_000) * 1_000_000,
  });
  const targetTurnUid = scenario.allocation.targetTurnUids[0]!;
  const running = clone(
    TurnSchema,
    scenario.repository.findTurnView(targetTurnUid)!.turn!,
  );
  running.status = TurnStatus.RUNNING;
  running.startedAt = clone(TimestampSchema, timestampValue);
  scenario.repository.append(scenario.values.spaceUid, {
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "turnStarted",
        value: create(TurnStartedSchema, { turn: running }),
      },
    }),
    participantUid: scenario.values.targetParticipantUid,
    emittedAt: completedAt,
  });
  scenario.repository.append(scenario.values.spaceUid, {
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "turnCompleted",
        value: create(TurnCompletedSchema, {
          turnUid: targetTurnUid,
          completedAt: timestampValue,
          dispatchStatusChanged: create(DispatchStatusChangedSchema, {
            dispatchUid: scenario.allocation.dispatchUid,
            status: DispatchStatus.COMPLETED,
            targets: [create(DispatchTargetSchema, {
              participantUid: scenario.values.targetParticipantUid,
              turnUid: targetTurnUid,
              turnStatus: TurnStatus.COMPLETED,
            })],
            completedAt: timestampValue,
          }),
        }),
      },
    }),
    participantUid: scenario.values.targetParticipantUid,
    emittedAt: completedAt,
  });
}

export function admitAgent(repository: DurableSpaceLedgerRepository): void {
  repository.admitParticipant(
    "spc_alpha",
    create(ParticipantSchema, {
      participantUid: "prt_agent",
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Agent",
      agentUid: "agt_one",
      principalUid: "prn_agent",
      createdAt: timestamp(2n),
    }),
  );
}

export function ledger(
  event: SpaceLedgerEvent["event"],
): SpaceLedgerEvent {
  return create(SpaceLedgerEventSchema, { event });
}

export function pendingBudgetWorkAsk(input: {
  readonly askUid: string;
  readonly spaceUid: string;
  readonly threadUid: string;
  readonly askingParticipantUid: string;
  readonly dispatchUid: string;
  readonly createdAtSeconds: bigint;
}) {
  return create(AskSchema, {
    askUid: input.askUid,
    spaceUid: input.spaceUid,
    askingParticipantUid: input.askingParticipantUid,
    threadUid: input.threadUid,
    dispatchUid: input.dispatchUid,
    kind: AskKind.BUDGET,
    state: AskState.PENDING,
    prompt: "Approve more budget?",
    allowsFreeText: true,
    commitMode: AnswerCommitMode.FORK_RESUME,
    detail: {
      case: "budget",
      value: create(BudgetDetailSchema, {
        dispatchUid: input.dispatchUid,
        exceeded: create(BudgetExceededSchema, {
          dispatchUid: input.dispatchUid,
          askUid: input.askUid,
        }),
      }),
    },
    raisedSeq: 0n,
    createdAt: timestamp(input.createdAtSeconds),
  });
}

export function updatedThread(title: string): Thread {
  const thread = clone(ThreadSchema, foundation().thread);
  thread.title = title;
  thread.updatedAt = timestamp(2n);
  return thread;
}

export function threadUpdated(title: string): SpaceLedgerEvent {
  return ledger({
    case: "threadUpdated",
    value: create(ThreadUpdatedSchema, { thread: updatedThread(title) }),
  });
}

export function turn(
  uid: string,
  participantUid: string,
  status: TurnStatus,
) {
  const value = create(TurnSchema, {
    turnUid: uid,
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid,
    dispatchUid: "dsp_one",
    rootTurnUid: "turn_input",
    ...(uid === "turn_input" ? {} : { replyToTurnUid: "turn_input" }),
    status,
    createdAt: timestamp(uid === "turn_input" ? 3n : 4n),
  });
  if (uid === "turn_input") value.completedAt = timestamp(3n);
  if (status === TurnStatus.RUNNING) value.startedAt = timestamp(4n);
  return value;
}

export function dispatchCreated(): SpaceLedgerEvent {
  return ledger({
    case: "dispatchCreated",
    value: create(DispatchCreatedSchema, {
      dispatch: create(DispatchSchema, {
        dispatchUid: "dsp_one",
        spaceUid: "spc_alpha",
        threadUid: "thr_main",
        inputTurnUid: "turn_input",
        status: DispatchStatus.RUNNING,
        targets: [
          create(DispatchTargetSchema, {
            participantUid: "prt_agent",
            turnUid: "turn_agent",
            turnStatus: TurnStatus.QUEUED,
          }),
        ],
        createdAt: timestamp(3n),
      }),
      inputTurn: turn("turn_input", "prt_owner", TurnStatus.COMPLETED),
      targetTurns: [turn("turn_agent", "prt_agent", TurnStatus.QUEUED)],
    }),
  });
}

export function turnStarted(): SpaceLedgerEvent {
  return ledger({
    case: "turnStarted",
    value: create(TurnStartedSchema, {
      turn: turn("turn_agent", "prt_agent", TurnStatus.RUNNING),
    }),
  });
}

export function partAdded(): SpaceLedgerEvent {
  return ledger({
    case: "partAdded",
    value: create(TurnPartAddedSchema, {
      turnUid: "turn_agent",
      partIndex: 0,
      part: create(ContentPartSchema, {
        part: {
          case: "text",
          value: create(TextPartSchema, { text: "hello" }),
        },
      }),
    }),
  });
}

export function memoryEntry(
  memoryEntryUid: string,
  options: {
    readonly creator?: string;
    readonly createdOffset?: bigint;
    readonly key?: string;
    readonly tags?: readonly string[];
    readonly kind?: MemoryEntryKind;
    readonly supersedesMemoryEntryUid?: string;
    readonly expiresOffset?: bigint;
  } = {},
) {
  return create(MemoryEntrySchema, {
    memoryEntryUid,
    spaceUid: "spc_alpha",
    kind: options.kind ?? MemoryEntryKind.NOTE,
    parts: [create(ContentPartSchema, {
      part: {
        case: "text",
        value: create(TextPartSchema, { text: memoryEntryUid }),
      },
    })],
    tags: [...(options.tags ?? [])],
    ...(options.key === undefined ? {} : { key: options.key }),
    ...(options.supersedesMemoryEntryUid === undefined
      ? {}
      : { supersedesMemoryEntryUid: options.supersedesMemoryEntryUid }),
    createdByParticipantUid: options.creator ?? "prt_owner",
    createdAt: timestamp(options.createdOffset ?? 10n),
    ...(options.expiresOffset === undefined
      ? {}
      : { expiresAt: timestamp(options.expiresOffset) }),
  });
}

export function memoryIdempotency(key: string, request = key) {
  return {
    principalUid: "pri_00000000000070008000000000000001",
    method: "spaces.v1.MemoryService.WriteMemoryEntry",
    key,
    requestBytes: new TextEncoder().encode(request),
  };
}

export function artifact(uid = "art_one", createdOffset = 10n) {
  return create(ArtifactSchema, {
    artifactUid: uid,
    spaceUid: "spc_alpha",
    kind: ArtifactKind.FILE,
    name: uid,
    description: "test artifact",
    createdByParticipantUid: "prt_owner",
    createdAt: timestamp(createdOffset),
  });
}

export function artifactIdempotency(method: string, key: string, request = key) {
  return {
    principalUid: "pri_00000000000070008000000000000001",
    method,
    key,
    requestBytes: new TextEncoder().encode(request),
  };
}

export function transfer(
  uid: string,
  direction: TransferDirection,
  bytes: Uint8Array,
  declaredSha = sha256(bytes),
  chunkSize = 2n,
) {
  return create(TransferSchema, {
    transferUid: uid,
    direction,
    state: direction === TransferDirection.DOWNLOAD
      ? TransferState.COMPLETE
      : TransferState.OPEN,
    sizeBytes: BigInt(bytes.byteLength),
    contentSha256: declaredSha,
    chunkSizeBytes: chunkSize,
    chunkCount: bytes.byteLength === 0
      ? 0n
      : (BigInt(bytes.byteLength) + chunkSize - 1n) / chunkSize,
    expiresAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)) + 900n,
    }),
  });
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export function framedTestSha256(
  domain: string,
  components: readonly Uint8Array[],
): Uint8Array {
  const hash = createHash("sha256");
  hash.update(domain);
  hash.update(Uint8Array.of(0));
  for (const component of components) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

export function partDelta(text = " world"): SpaceLedgerEvent {
  return ledger({
    case: "partDelta",
    value: create(TurnPartDeltaSchema, {
      turnUid: "turn_agent",
      partIndex: 0,
      appendText: text,
    }),
  });
}

export function downgradeWorkEligibilityToV51(path: string): void {
  const database = new Database(path, { strict: true });
  try {
    const transaction = database.transaction(() => {
      const row = database.query(
        `SELECT work_attempt_uid, work_item_uid, space_uid, method,
                idempotency_key, request, request_sha256, pre_work_item,
                pre_work_item_sha256, actor_context, actor_context_sha256,
                actor_response, actor_response_sha256, execution_context,
                execution_context_sha256, execution_response,
                execution_response_sha256, evaluated_at,
                evaluator_revision_sha256, grant_audit_as_of_seq,
                attempt_board_seq, item_board_seq
         FROM work_start_eligibility`,
      ).get() as Record<string, Uint8Array | string>;
      const text = (name: string) =>
        new TextEncoder().encode(row[name] as string);
      const bytes = (name: string) => row[name] as Uint8Array;
      const rowSha256 = framedTestSha256(
        "spaces.v1/work-start-eligibility-row/v1",
        [
          text("work_attempt_uid"),
          text("work_item_uid"),
          text("space_uid"),
          text("method"),
          text("idempotency_key"),
          bytes("request_sha256"),
          bytes("pre_work_item_sha256"),
          bytes("actor_context_sha256"),
          bytes("actor_response_sha256"),
          bytes("execution_context_sha256"),
          bytes("execution_response_sha256"),
          bytes("evaluated_at"),
          bytes("evaluator_revision_sha256"),
          bytes("grant_audit_as_of_seq"),
          bytes("attempt_board_seq"),
          bytes("item_board_seq"),
        ],
      );
      database.exec(`
        DROP TRIGGER work_start_eligibility_v2_insert;
        DROP TRIGGER work_start_eligibility_update;
      `);
      database.query(
        `UPDATE work_start_eligibility
         SET evidence_version = 1,
             grant_set_sha256 = NULL,
             principal_authorization_host_uid = NULL,
             principal_authorization_as_of_seq = NULL,
             principal_authorization_as_of_digest = NULL,
             actor_principal_source_seq = NULL,
             actor_principal_source_digest = NULL,
             execution_principal_source_seq = NULL,
             execution_principal_source_digest = NULL,
             row_sha256 = ?`,
      ).run(rowSha256);
      for (
        const column of [
          "grant_set_sha256",
          "execution_principal_source_digest",
          "execution_principal_source_seq",
          "actor_principal_source_digest",
          "actor_principal_source_seq",
          "principal_authorization_as_of_digest",
          "principal_authorization_as_of_seq",
          "principal_authorization_host_uid",
          "evidence_version",
        ]
      ) {
        database.exec(
          `ALTER TABLE work_start_eligibility DROP COLUMN ${column}`,
        );
      }
      database.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        CREATE TRIGGER work_start_eligibility_update
        BEFORE UPDATE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is immutable');
        END;
        PRAGMA user_version = 51;
      `);
    });
    transaction.immediate();
  } finally {
    database.close(false);
  }
}

export function equalMessages<Desc extends Parameters<typeof equals>[0]>(
  schema: Desc,
  left: readonly Parameters<typeof equals<Desc>>[1][],
  right: readonly Parameters<typeof equals<Desc>>[2][],
): boolean {
  return left.length === right.length &&
    left.every((value, index) => equals(schema, value, right[index]!));
}

export function sequenceBytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  let remaining = value;
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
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
  copyFileSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  createHash,
} from "node:crypto";
export {
  clone,
  create,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export type {
  SpaceLedgerEvent,
  Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  AnswerCommitMode,
  AskAnswerSchema,
  AskCancellationSchema,
  AskExpirySchema,
  AskKind,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
  BudgetDetailSchema,
  BudgetExceededSchema,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  ReadCursorSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
  ThreadUpdatedSchema,
  TurnCompletedSchema,
  TurnRejectedSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnStatus,
  SecurityProfileSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  CreateGrantRequestSchema,
  RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  CommandResultSchema,
  CommandSpecSchema,
  VerificationContractSchema,
  WorkAttemptState,
  WorkCancelReason,
  WorkItemState,
  WorkMode,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  CancelWorkItemRequestSchema,
  CreateWorkItemRequestSchema,
  ListWorkAttemptsResponseSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotResponseSchema,
  PauseWorkItemRequestSchema,
  ResumeWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
  ReportWorkEffectResultRequestSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
  WorkSnapshotRowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  ConsumeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  ArtifactKind,
  ArtifactSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
  MemoryEntryArchived_ArchiveReason,
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  DEFAULT_WORK_STORAGE_LIMITS,
  DurableAskCapacityError,
  DurableArtifactQuotaError,
  DurableBoardEventFrameCapacityError,
  DurableLedgerInvariantError,
  type DurableGrantPromptCapabilityPolicy,
  DurableSpaceLedgerRepository,
  DurableTransferIntegrityError,
  DurableWorkCapacityError,
  DurableWorkResponseFrameCapacityError,
  grantPromptPolicyRevisionSha256,
} from "./durable-space-ledger.ts";
export {
  protoJsonSuccessResponseFrameByteLength,
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
} from "./work-page-cursor.ts";
export {
  canonicalCreateDispatchRequestBytes,
  createWorkDispatchRequest,
  WORK_DISPATCH_METHOD,
} from "./work-dispatch-identity.ts";
export {
  WorkRpcService,
} from "./work-service.ts";
export {
  workEffectOperationInputSha256,
} from "./work-effect-kernel.ts";
export {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
export {
  grantApprovalSubjectSha256,
  type VerifiedGrantApprovalReceipt,
} from "./grant-approval.ts";
