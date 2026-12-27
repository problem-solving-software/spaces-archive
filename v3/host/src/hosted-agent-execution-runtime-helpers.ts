import {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  create,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionProfile,
  keyPair,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  NOW,
  sign,
  timestamp,
  canonicalProtoBytes,
  sha256,
  type HostWorkerExecutionResult,
} from "./host-worker-execution-test-support.ts";
import type {
  NativeWorkerBridge,
} from "./native-host-worker-relay.ts";
import {
  HostedAgentExecutionRuntime,
} from "./hosted-agent-execution-runtime.ts";
import type {
  HostedAgentDispatchServiceOptions,
  HostedAgentDispatchWork,
  PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";

export const ALLOWED_HARNESS_REFS = ["harness.test"] as const;

export function inertBridge(events: string[] = []): NativeWorkerBridge & {
  connect(): void;
  sendReady(): void;
  close(): void;
} {
  return {
    connect() {
      events.push("bridge-connect");
    },
    sendReady() {
      events.push("bridge-ready");
    },
    close() {
      events.push("bridge-close");
    },
    workerStart() {
      events.push("worker-start");
      throw new Error("worker bridge should not be reached by this runtime test");
    },
    workerAdvance() {
      throw new Error("worker bridge should not advance in this runtime test");
    },
    workerInterrupt() {
      throw new Error("worker bridge should not interrupt in this runtime test");
    },
    workerFinish() {
      throw new Error("worker bridge should not finish in this runtime test");
    },
    workerAbort() {
      events.push("worker-abort");
      return new Uint8Array();
    },
  };
}

export function proposedSession() {
  return create(AgentSessionSchema, {
    agentSessionUid: "ags_one",
    agentUid: "agt_agent",
    participantUid: "prt_agent",
    spaceUid: "spc_alpha",
    threadUid: "thr_main",
    harnessRef: "harness.test",
    providerRef: "provider.test",
    modelRef: "model.test",
    state: AgentSessionState.STARTING,
    createdAt: timestamp(-60),
    updatedAt: timestamp(-60),
  });
}

export function policy(
  repository: DurableSpaceLedgerRepository,
): (work: HostedAgentDispatchWork) => PreparedHostedAgentExecution | undefined {
  return (work) => {
    const agentSession = repository.findAgentSession("ags_one") ?? proposedSession();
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
    return {
      agentSession,
      materializedContext,
      contextManifest,
      authority: create(ExecutionAuthoritySchema, {
        resources: { maximumOutputBytes: 4_096n, maximumContextBytes: 4_096n },
      }),
      executionProfile: ExecutionProfile.NATIVE,
      authorizingGrantUids: [],
    };
  };
}

export function dispatchOptions(
  repository: DurableSpaceLedgerRepository,
  overrides: Partial<
    Omit<HostedAgentDispatchServiceOptions, "repository" | "coordinator">
  > = {},
): Omit<HostedAgentDispatchServiceOptions, "repository" | "coordinator"> {
  let uidOrdinal = 0;
  return {
    allowedHarnessRefs: ALLOWED_HARNESS_REFS,
    workerRef: "worker_local",
    now: () => NOW,
    allocateUid: (prefix) => `${prefix}_runtime_${++uidOrdinal}`,
    signExecutionLease: (payload) => sign(null, payload, keyPair.privateKey),
    prepareExecution: policy(repository),
    ...overrides,
  };
}

export function fakeExecution(): HostWorkerExecutionResult {
  return {
    outcome: "cancelledBeforeConsume",
    generation: 0n,
    state: ExecutionLeaseState.REVOKED,
    replayed: true,
  };
}

export function patchStartup(
  runtime: HostedAgentExecutionRuntime,
  events: string[],
  options: {
    readonly askRecovery?: () => Promise<number>;
    readonly pendingInterruptionRecovery?: () => Promise<number>;
    readonly stopAuthority?: () => Promise<void>;
    readonly execute?: () => Promise<HostWorkerExecutionResult>;
  } = {},
): void {
  const coordinator = runtime.coordinator;
  coordinator.recoverLostAgentTurnAsksBeforePresence =
    options.askRecovery ?? (async () => {
      events.push("ask-recovery");
      return 0;
    });
  coordinator.recoverPendingInterruptionsUntilSettled =
    options.pendingInterruptionRecovery ?? (async () => {
      events.push("interruption-recovery");
      return 0;
    });
  coordinator.startAuthorityExpiryOwnership = () => {
    events.push("expiry-start");
  };
  coordinator.stopAuthorityExpiryOwnership =
    options.stopAuthority ?? (async () => {
      events.push("expiry-stop");
    });
  coordinator.execute =
    options.execute ?? (async () => {
      events.push("execute");
      return fakeExecution();
    });
}

export function observeStartup(
  repository: DurableSpaceLedgerRepository,
  events: string[],
  options: { readonly throwOnObserve?: Error } = {},
): void {
  const original = repository.observeCommits.bind(repository);
  repository.observeCommits = ((observer) => {
    events.push("dispatch-start");
    if (options.throwOnObserve !== undefined) throw options.throwOnObserve;
    const unsubscribe = original(observer);
    return () => {
      events.push("dispatch-unsubscribe");
      unsubscribe();
    };
  }) as DurableSpaceLedgerRepository["observeCommits"];
}

// Re-export for split test files.
export {
  AgentSessionSchema,
  AgentSessionState,
  ContextManifestSchema,
  create,
  deferred,
  describe,
  drainMicrotasks,
  DurableSpaceLedgerRepository,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionProfile,
  expect,
  keyPair,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  NOW,
  openPrepared,
  sign,
  test,
  timestamp,
  TurnStatus,
  waitForCondition,
  canonicalProtoBytes,
  sha256,
  type HostWorkerExecutionResult,
} from "./host-worker-execution-test-support.ts";
export type {
  NativeWorkerBridge,
} from "./native-host-worker-relay.ts";
export {
  HostedAgentExecutionRuntime,
} from "./hosted-agent-execution-runtime.ts";
export type {
  HostedAgentDispatchServiceOptions,
  HostedAgentDispatchWork,
  PreparedHostedAgentExecution,
} from "./hosted-agent-dispatch-service.ts";
