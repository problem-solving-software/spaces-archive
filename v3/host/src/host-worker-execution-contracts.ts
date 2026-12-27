import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
type AcknowledgeExecutionLeaseInterruptionResponse,
type CompleteExecutionLeaseRequest
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
VerifiedNativeWorkerAbsence,
VerifiedRecoverySuccessorTeardown,
VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";


export class HostWorkerExecutionError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "HostWorkerExecutionError";
  }
}

/**
 * Private, transport-neutral relay for one Host-owned Worker generation.
 * Bodies are opaque canonical generated protobuf binary. Implementations must
 * make abort idempotent, terminate any pending start/advance for that
 * generation before it resolves, and never reuse a generation after finish or abort.
 */
export interface WorkerRelay {
  /**
   * Returns the exact installed-Codex seal admitted by this relay's native
   * bridge session. Persistent Codex launch is unavailable when absent.
   */
  installedCodexSeal?(): Uint8Array | Promise<Uint8Array>;
  /** Returns the exact installed-Claude-Code seal admitted by this bridge session. */
  installedClaudeCodeSeal?(): Uint8Array | Promise<Uint8Array>;
  start(
    generation: bigint,
    body: Uint8Array,
    launchProfile?: WorkerLaunchProfile,
    installedProviderSeal?: InstalledProviderSeal,
  ): Uint8Array | Promise<Uint8Array>;
  advance(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array>;
  /**
   * Idempotently delivers one exact interruption body and resolves with the
   * generation's ordinary-exchange acknowledgement request. It must arbitrate
   * that request ahead of any losing progress/completion frame.
   */
  interrupt(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array>;
  forceCleanup?(
    generation: bigint,
    interruptionSha256: Uint8Array,
  ): Promise<{
    readonly generation: bigint;
    readonly interruptionSha256: Uint8Array;
    readonly processGroupReaped: true;
  }>;
  proveAbsence?(generation: bigint): Promise<VerifiedNativeWorkerAbsence>;
  teardownRecoverySuccessor?(
    generation: bigint,
    cancellationRequestSha256: Uint8Array,
  ): Promise<VerifiedRecoverySuccessorTeardown>;
  teardownGeneration?(
    generation: bigint,
    teardownRequestSha256: Uint8Array,
  ): Promise<VerifiedWorkerGenerationTeardown>;
  finish(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array>;
  abort(generation: bigint, body: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export interface HostWorkerCompletedResult {
  readonly outcome: "completed";
  readonly generation: bigint;
  readonly completion: CompleteExecutionLeaseRequest;
  readonly workerAcknowledged: boolean;
  readonly replayed: boolean;
}

export interface HostWorkerInterruptedResult {
  readonly outcome: "interrupted";
  readonly generation: bigint;
  readonly acknowledgement: AcknowledgeExecutionLeaseInterruptionResponse;
  readonly workerAcknowledged: boolean;
  readonly replayed: boolean;
}

export interface HostWorkerCancelledBeforeConsumeResult {
  readonly outcome: "cancelledBeforeConsume";
  readonly generation: bigint;
  readonly state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED;
  readonly replayed: boolean;
}

export type HostWorkerExecutionResult =
  | HostWorkerCompletedResult
  | HostWorkerInterruptedResult
  | HostWorkerCancelledBeforeConsumeResult;

export interface HostWorkerDeadlineScheduler {
  now(): Date;
  waitUntil(deadline: Date, signal: AbortSignal): Promise<void>;
}

const AGENT_TURN_ASK_RUNTIME = Symbol(
  "agent-turn-ask-runtime",
);

export interface HostWorkerAgentTurnAskRuntime {
  readonly [AGENT_TURN_ASK_RUNTIME]: true;
  allocateAskUid(): string;
}

/**
 * Creates the production configuration that enables the private Worker Ask
 * exchange. Public Ask capability activation remains independently fenced by
 * the Router until every AskService owner is complete.
 */
export function createAgentTurnAskRuntime(
  allocateAskUid: () => string,
): HostWorkerAgentTurnAskRuntime {
  if (typeof allocateAskUid !== "function") {
    throw new TypeError("Agent-Turn Ask UID allocator is invalid");
  }
  return {
    [AGENT_TURN_ASK_RUNTIME]: true,
    allocateAskUid,
  };
}

export interface HostWorkerExecutionCoordinatorOptions {
  readonly maximumFrameBytes?: number;
  readonly scheduler?: HostWorkerDeadlineScheduler;
  readonly interruptionGraceMs?: number;
  readonly forceRetryMs?: number;
  readonly agentTurnAskRuntime?: HostWorkerAgentTurnAskRuntime;
}

export interface HostWorkerCancellationOptions {
  readonly actorParticipantUid?: string;
  readonly signal?: AbortSignal;
}


export { WorkerLaunchProfile } from "./worker-launch-profile.ts";

export function isHostWorkerAgentTurnAskRuntime(
  runtime: HostWorkerAgentTurnAskRuntime,
): boolean {
  return runtime[AGENT_TURN_ASK_RUNTIME] === true;
}
