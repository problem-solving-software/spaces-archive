import {
  afterEach,
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ContentPartSchema,
  ContextManifestSchema,
  create,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionProfile,
  expect,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  sha256,
  sign,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnStatus,
  canonicalProtoBytes,
  type HarnessRunner,
} from "./host-worker-execution-test-support.ts";
import {
  DispatchCreatedSchema,
  ParticipantKind,
  ParticipantSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  databasePath,
  TurnSchema,
  cleanupCoordinatorTestDirectories,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  ExecutionLeaseSchema,
  keyPair,
  NOW,
  prepare,
  timestamp,
  waitForCondition,
} from "./host-worker-execution-test-support.ts";
import {
  AgentTurnProgressSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  HostedAgentDispatchService,
  type HostedAgentDispatchServiceOptions,
  type HostedAgentDispatchWork,
  type PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";

export const ALLOWED_HARNESS_REFS = ["harness.test"] as const;

export const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");

export function proposedSession(
  overrides: { readonly harnessRef?: string; readonly state?: AgentSessionState } = {},
) {
  return create(AgentSessionSchema, {
    agentSessionUid: "ags_one",
    agentUid: "agt_agent",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: overrides.harnessRef ?? "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: overrides.state ?? AgentSessionState.STARTING,
    createdAt: timestamp(-60),
    updatedAt: timestamp(-60),
  });
}

export function policy(
  repository: DurableSpaceLedgerRepository,
  overrides: {
    readonly harnessRef?: string;
    readonly serves?: boolean;
    readonly mutate?: (
      prepared: PreparedHostedAgentExecution,
      work: HostedAgentDispatchWork,
    ) => PreparedHostedAgentExecution | undefined;
  } = {},
) {
  return (work: HostedAgentDispatchWork): PreparedHostedAgentExecution | undefined => {
    if (overrides.serves === false) return undefined;
    const durable = repository.findAgentSession("ags_one");
    const agentSession = durable ?? proposedSession(
      overrides.harnessRef === undefined ? {} : { harnessRef: overrides.harnessRef },
    );
    const materializedContext = create(MaterializedExecutionContextSchema, {
      inputTurnUid: work.inputTurn.turnUid,
      turns: [create(MaterializedTurnSchema, {
        turnUid: work.inputTurn.turnUid,
        participantUid: work.inputTurn.participantUid,
        threadUid: work.inputTurn.threadUid,
        spaceUid: work.inputTurn.spaceUid,
        contentParts: work.inputTurn.parts.map((part, partIndex) =>
          create(MaterializedContentPartSchema, { partIndex, part })
        ),
      })],
    });
    const cleared = create(ContextManifestSchema, {
      turnUids: [work.inputTurn.turnUid],
      canonicalSha256: new Uint8Array(),
    });
    const contextManifest = create(ContextManifestSchema, {
      ...cleared,
      canonicalSha256: sha256(canonicalProtoBytes(ContextManifestSchema, cleared)),
    });
    const authority = create(ExecutionAuthoritySchema, {
      resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n },
    });
    const prepared: PreparedHostedAgentExecution = {
      agentSession,
      materializedContext,
      contextManifest,
      authority,
      executionProfile: ExecutionProfile.NATIVE,
      authorizingGrantUids: [],
    };
    return overrides.mutate === undefined
      ? prepared
      : overrides.mutate(prepared, work);
  };
}

export function echoHarness(observed: string[]): HarnessRunner {
  return async (context) => {
    observed.push(context.lease.executionLeaseUid);
    if (context.agentSession.providerSessionRef === undefined) {
      await context.bindAgentSessionProvider(
        `test-echo:${context.lease.agentSessionUid}`,
        `test-echo-bind:${context.lease.executionLeaseUid}`,
        AgentProviderSessionPersistence.EPHEMERAL,
      );
    }
    const text = `echo:${context.materializedContext.turns[0]?.contentParts[0]?.part?.part.case === "text"
      ? context.materializedContext.turns[0]!.contentParts[0]!.part!.part.value.text
      : ""}`;
    await context.reportProgress(create(AgentTurnProgressSchema, {
      progress: {
        case: "partAdded",
        value: create(TurnPartAddedSchema, {
          turnUid: context.lease.turnUid!,
          partIndex: 0,
          part: create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text }) },
          }),
        }),
      },
    }));
    return {
      text,
      finalParts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text }) },
      })],
    };
  };
}

export function gatedHarness(
  started: string[],
  gates: Map<string, () => void>,
  finished: string[] = [],
  lifecycle: string[] = [],
): HarnessRunner {
  return async (context) => {
    const turnUid = context.lease.turnUid!;
    started.push(turnUid);
    lifecycle.push(`start:${turnUid}`);
    await new Promise<void>((resolve) => gates.set(turnUid, resolve));
    finished.push(turnUid);
    lifecycle.push(`finish:${turnUid}`);
    const text = `echo:${turnUid}`;
    return {
      text,
      finalParts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text }) },
      })],
    };
  };
}

export function coordinatorFor(
  repository: DurableSpaceLedgerRepository,
  relay: InProcessWorkerRelay,
): HostWorkerExecutionCoordinator {
  return new HostWorkerExecutionCoordinator(repository, relay, {});
}

export function serviceOptions(
  repository: DurableSpaceLedgerRepository,
  coordinator: HostWorkerExecutionCoordinator,
  overrides: Partial<HostedAgentDispatchServiceOptions> = {},
): HostedAgentDispatchServiceOptions {
  let uidOrdinal = 0;
  return {
    repository,
    coordinator,
    allowedHarnessRefs: ALLOWED_HARNESS_REFS,
    workerRef: "worker_local",
    now: () => NOW,
    allocateUid: (prefix) => `${prefix}_service_${++uidOrdinal}`,
    signExecutionLease: (payload) => sign(null, payload, keyPair.privateKey),
    prepareExecution: policy(repository),
    ...overrides,
  };
}

export async function persistIssuedLeaseAfterFailedHandoff(): Promise<{
  readonly path: string;
  readonly frame: Uint8Array;
}> {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => NOW);
  prepare(repository);
  const failures: unknown[] = [];
  const coordinator = coordinatorFor(
    repository,
    new InProcessWorkerRelay(echoHarness([])),
  );
  coordinator.execute = async () => {
    throw new Error("WORKER_HANDOFF_LOST");
  };
  const service = new HostedAgentDispatchService(serviceOptions(
    repository,
    coordinator,
    { onExecutionFailed: (error) => { failures.push(error); } },
  ));
  service.start();
  await waitForCondition(() => failures.length === 1);
  await service.stop();
  const current = repository.findAgentTurnExecution("trn_agent")?.currentExecutionLease;
  expect(current?.state).toBe(ExecutionLeaseState.ISSUED);
  const frame = canonicalProtoBytes(ExecutionLeaseSchema, current!.lease);
  repository.close();
  return { path, frame };
}

export function turnStartedCount(
  repository: DurableSpaceLedgerRepository,
  turnUid: string,
): number {
  let count = 0;
  for (const envelope of repository.replay("spc_alpha", 1n)) {
    if (envelope.event.case !== "ledger") continue;
    const event = envelope.event.value.event;
    if (
      event.case === "turnStarted" &&
      event.value.turn?.turnUid === turnUid
    ) {
      count += 1;
    }
  }
  return count;
}

export function sessionForRecoverySuccessor() {
  return create(AgentSessionSchema, {
    ...proposedSession({ state: AgentSessionState.READY }),
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: "spaces.test.provider-state.v1",
  });
}

export function appendTwoTargetDispatch(repository: DurableSpaceLedgerRepository): void {
  const input = create(TurnSchema, {
    turnUid: "trn_multi_input",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    participantUid: "prt_owner",
    dispatchUid: "dsp_multi",
    rootTurnUid: "trn_multi_input",
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "fixture input" }) },
    })],
    createdAt: timestamp(-30),
    completedAt: timestamp(-30),
  });
  repository.admitParticipant("spc_alpha", create(ParticipantSchema, {
    participantUid: "prt_agent_two",
    principalUid: "pri_agent_two",
    agentUid: "agt_agent",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Agent Two",
    createdAt: timestamp(-60),
  }));
  const participantByTurn = new Map([
    ["trn_multi_b", "prt_agent"],
    ["trn_multi_a", "prt_agent_two"],
  ]);
  const targets = ["trn_multi_b", "trn_multi_a"].map((turnUid) =>
    create(TurnSchema, {
      turnUid,
      spaceUid: "spc_alpha",
      threadUid: "thr_main",
      participantUid: participantByTurn.get(turnUid)!,
      dispatchUid: "dsp_multi",
      rootTurnUid: input.turnUid,
      replyToTurnUid: input.turnUid,
      status: TurnStatus.QUEUED,
      createdAt: timestamp(-29),
    })
  );
  repository.append("spc_alpha", {
    participantUid: "prt_owner",
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated",
        value: create(DispatchCreatedSchema, {
          dispatch: create(DispatchSchema, {
            dispatchUid: "dsp_multi",
            spaceUid: "spc_alpha",
            threadUid: "thr_main",
            inputTurnUid: input.turnUid,
            status: DispatchStatus.RUNNING,
            targets: targets.map((turn) =>
              create(DispatchTargetSchema, {
                participantUid: turn.participantUid,
                turnUid: turn.turnUid,
                turnStatus: turn.status,
              })
            ),
          }),
          inputTurn: input,
          targetTurns: targets,
        }),
      },
    }),
  });
}

afterEach(() => {
  cleanupCoordinatorTestDirectories();
});

// Re-export for split test files.
export {
  afterEach,
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ContentPartSchema,
  ContextManifestSchema,
  create,
  describe,
  drainMicrotasks,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionProfile,
  expect,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  sha256,
  sign,
  test,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnStatus,
  canonicalProtoBytes,
  type HarnessRunner,
} from "./host-worker-execution-test-support.ts";
export {
  DispatchCreatedSchema,
  ParticipantKind,
  ParticipantSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  databasePath,
  TurnSchema,
  appendLaterAgentDispatch,
  appendSecondAgentDispatch,
  appendThirdAgentDispatch,
  cleanupCoordinatorTestDirectories,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  ExecutionLeaseSchema,
  keyPair,
  materializedContext,
  NOW,
  openPrepared,
  prepare,
  timestamp,
  signedLease,
  signedRecoveryLease,
  waitForCondition,
  fromBinary,
} from "./host-worker-execution-test-support.ts";
export {
  AgentTurnProgressSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  HostedAgentDispatchService,
  type HostedAgentDispatchServiceOptions,
  type HostedAgentDispatchWork,
  type PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";
