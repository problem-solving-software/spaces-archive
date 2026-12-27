import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
type AutonomyGenerationTeardownReceipt,
type BudgetPreconsumeGenerationTeardownReceipt,
type DurableAgentTurnAskPreparedResolution,
type DurableSpaceLedgerRepository,
type GrantExpiryGenerationTeardownReceipt,
type GrantGenerationTeardownReceipt,
type RecoverySuccessorPendingGenerationTeardown
} from "./durable-space-ledger.ts";
import type {
VerifiedWorkerGenerationTeardown
} from "./native-host-worker-relay.ts";


import type {
HostWorkerAgentTurnAskRuntime,
HostWorkerDeadlineScheduler,
HostWorkerInterruptedResult,
WorkerRelay,
} from "./host-worker-execution-contracts.ts";
import type { HostWorkerExecutionCoordinator } from "./host-worker-execution-coordinator-core.ts";

export interface ActiveExecution {
  readonly generation: bigint;
  readonly terminal: Deferred<HostWorkerInterruptedResult>;
  readonly recoverySettlement: Deferred<void>;
  interruptionKind: "terminal" | "budget" | "accounting";
  interruptionCommitted: boolean;
  interruptionSha256?: Uint8Array;
  terminalSettled: boolean;
  gracefulFinalized: boolean;
  withdrawn: boolean;
  finalization?: Promise<HostWorkerInterruptedResult>;
  finalizationRequest?: Uint8Array;
  forcedCleanup?: Promise<HostWorkerInterruptedResult>;
  deadlineAbort?: AbortController;
  forceAbort?: AbortController;
  forceRetryCount: number;
  forceBlocked?: unknown;
  preconsumeCancellationState?: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED;
  preconsumeBrandedTeardown?: Promise<VerifiedWorkerGenerationTeardown>;
  preconsumeCleanupConfirmed: boolean;
  preconsumeCleanup?: Promise<void>;
  executionDone?: Deferred<void>;
  executionSettled: boolean;
  agentTurnAsk?: ActiveAgentTurnAsk;
}

export interface ActiveAgentTurnAsk {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly prepared: Deferred<DurableAgentTurnAskPreparedResolution>;
  readonly finalized: Deferred<void>;
  phase: "waitingResolution" | "waitingAcknowledgement";
  delivery?: DurableAgentTurnAskPreparedResolution;
  deadlineAbort?: AbortController;
}

export interface ActiveAuthorityExpiryLoop {
  readonly lifecycleAbort: AbortController;
  wakeAbort?: AbortController;
  unsubscribe: () => void;
  promise: Promise<void>;
}


export interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export interface CoordinatorState {
  readonly ledger: DurableSpaceLedgerRepository;
  readonly relay: WorkerRelay;
  readonly maximumFrameBytes: number;
  readonly scheduler: HostWorkerDeadlineScheduler;
  readonly interruptionGraceMs: number;
  readonly forceRetryMs: number;
  readonly agentTurnAskRuntime: HostWorkerAgentTurnAskRuntime | undefined;
  readonly activeExecutions: Map<string, ActiveExecution>;
  readonly activeAgentTurnAsks: Map<string, ActiveAgentTurnAsk>;
  readonly accountingPreconsumeTeardowns: Map<string, Promise<BudgetPreconsumeGenerationTeardownReceipt>>;
  readonly autonomyGenerationTeardowns: Map<string, Promise<AutonomyGenerationTeardownReceipt>>;
  readonly grantGenerationTeardowns: Map<string, Promise<GrantGenerationTeardownReceipt>>;
  readonly grantExpiryGenerationTeardowns: Map<string, Promise<GrantExpiryGenerationTeardownReceipt>>;
  readonly recoverySuccessorGenerationTeardowns: Map<string, Promise<RecoverySuccessorPendingGenerationTeardown>>;
  authorityExpiryLoop: ActiveAuthorityExpiryLoop | undefined;
  pendingInterruptionRecovery: Promise<number> | undefined;
}

export type CoordinatorOwner = HostWorkerExecutionCoordinator;

const states = new WeakMap<CoordinatorOwner, CoordinatorState>();

export function initializeCoordinatorState(
  owner: CoordinatorOwner,
  state: CoordinatorState,
): void {
  if (states.has(owner)) throw new Error("Host Worker coordinator state already initialized");
  states.set(owner, state);
}

export function coordinatorState(owner: CoordinatorOwner): CoordinatorState {
  const state = states.get(owner);
  if (state === undefined) throw new Error("Host Worker coordinator state is not initialized");
  return state;
}
