import {
  dispatchSessionModelMatches,
  dispatchSessionReasoningEffortMatches,
} from "./dispatch-lease-target.ts";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  ExecutionProfile,
  TurnStatus,
  type Dispatch,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionState,
  ExecutionAuthoritySchema,
  ExecutionLeaseState,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  MaterializedExecutionContextSchema,
  type AgentSession,
  type ContextManifest,
  type ExecutionAuthority,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ParticipantKind,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DrainableSerialWorkQueue } from "./drainable-serial-work-queue.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import type { HostWorkerExecutionCoordinator } from "./host-worker-execution-coordinator.ts";
import { validateHostedContext } from "./hosted-agent-dispatch-context-validation.ts";

const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/execution-lease\0");
const DEFAULT_LEASE_LIFETIME_SECONDS = 300;
const ED25519_SIGNATURE_BYTES = 64;

/**
 * One committed Dispatch target, in the durable commit order the ledger
 * recorded it. This is what the policy is asked to prepare execution for.
 */
export interface HostedAgentDispatchWork {
  readonly dispatch: Dispatch;
  readonly targetTurn: Turn;
  readonly inputTurn: Turn;
}

/** One work item plus the ledger sequence that produced it. */
interface SequencedHostedAgentDispatchWork extends HostedAgentDispatchWork {
  readonly seq: bigint;
}

/**
 * The policy answer for one target: which AgentSession runs it and under
 * exactly what authority.
 *
 * The session is either the durable record the ledger already holds or a newly
 * proposed STARTING session; issuance is what makes a proposal durable, so this
 * service never keeps process-local session truth. The native slice supplies
 * the restricted live-Codex workspace, executable, environment, network,
 * process, token, and usage authority through this same result.
 */
export interface PreparedHostedAgentExecution {
  readonly agentSession: AgentSession;
  readonly materializedContext: MaterializedExecutionContext;
  readonly contextManifest: ContextManifest;
  readonly authority: ExecutionAuthority;
  readonly executionProfile: ExecutionProfile;
  readonly authorizingGrantUids: readonly string[];
  /** Internal deterministic prompt input used by the Apple Intelligence digest validator. */
  readonly contextManifestPromptText?: string;
}

export interface HostedAgentDispatchServiceOptions {
  readonly repository: DurableSpaceLedgerRepository;
  /**
   * The single long-lived coordinator that owns the Host/Worker seam. This
   * service only calls `execute`; interruption, recovery, and expiry ownership
   * stay with whoever composed the coordinator.
   */
  readonly coordinator: HostWorkerExecutionCoordinator;
  /**
   * Closed set of harness refs this Host may execute. Harness selection comes
   * solely from the prepared `AgentSession.harness_ref` (spec 05 §3.3): a
   * session naming anything outside this set produces no lease and no effect.
   */
  readonly allowedHarnessRefs: readonly string[];
  readonly workerRef: string;
  readonly now: () => Date;
  /** Host-owned uid minting. This service never derives uids from other uids. */
  readonly allocateUid: (prefix: "exl" | "ags") => string;
  /**
   * Signs the domain-separated canonical lease bytes. Synchronous so a native
   * hidden or Secure Enclave key can compose without exposing key material.
   */
  readonly signExecutionLease: (payload: Uint8Array) => Uint8Array;
  /**
   * Resolves the execution policy for one target. Returning `undefined` means
   * this Host does not serve that target; it is not an error.
   */
  readonly prepareExecution: (
    work: HostedAgentDispatchWork,
  ) => PreparedHostedAgentExecution | undefined;
  readonly runIntelligenceTurn?: (work: HostedAgentDispatchWork) => void | Promise<void> | undefined;
  /**
   * Diagnostic only. It observes failures and must never be read as terminal
   * durable truth about a Turn.
   */
  readonly onExecutionFailed?: (error: unknown, target: Turn) => void;
}

/**
 * Observes committed Dispatches and executes each target this Host serves
 * through the Host/Worker seam.
 *
 * The service owns only coordination: it derives work in durable commit order,
 * asks the injected policy to prepare execution, validates that answer against
 * the durable target, then issues and signs an AGENT_TURN ExecutionLease and
 * hands it to the injected coordinator. Provider, harness, and tool effects
 * stay Worker-owned (spec 05 §2).
 *
 * Ordering is one global FIFO in durable commit order. The native Worker bridge
 * owns exactly one live generation, so overlapping executions — even across
 * distinct AgentSessions — would collide on it. This is the MVP bound, not a
 * statement about what the protocol permits.
 */
export class HostedAgentDispatchService {
  readonly #options: HostedAgentDispatchServiceOptions;
  readonly #allowedHarnessRefs: ReadonlySet<string>;
  /** The single global execution queue, in durable commit order. */
  readonly #queue = new DrainableSerialWorkQueue();
  /** Target Turns claimed in this process, so a replay never re-queues one. */
  readonly #claimedTurns = new Set<string>();
  /**
   * Per-Space oldest ledger sequence a released pre-issuance failure still owes
   * work for. Bounded by one entry per Space and cleared once re-enqueued, so a
   * failing signer cannot grow state or spin without a new commit.
   */
  readonly #retryFloor = new Map<string, bigint>();
  #unsubscribe: (() => void) | undefined;
  #lifecycle: "STOPPED" | "STARTING" | "STARTED" | "STOPPING" = "STOPPED";
  #stopPromise: Promise<void> | undefined;

  constructor(options: HostedAgentDispatchServiceOptions) {
    if (options.allowedHarnessRefs.length === 0) {
      throw new TypeError("hosted agent dispatch requires a non-empty harness allowlist");
    }
    if (!options.coordinator.coordinatesRepository(options.repository)) {
      throw new TypeError(
        "hosted agent dispatch coordinator must coordinate the same repository",
      );
    }
    this.#options = options;
    this.#allowedHarnessRefs = new Set(options.allowedHarnessRefs);
  }

  /**
   * Subscribes to committed Dispatches and adopts everything already pending.
   * Adoption runs after the subscription is live, so a Dispatch committed during
   * start is either observed or adopted — never dropped.
   */
  start(): void {
    if (this.#lifecycle !== "STOPPED") return;
    this.#lifecycle = "STARTING";
    const startupWork: SequencedHostedAgentDispatchWork[] = [];
    const startupTargetTurns = new Set<string>();
    const bufferStartupWork = (
      work: SequencedHostedAgentDispatchWork,
    ): void => {
      if (startupTargetTurns.has(work.targetTurn.turnUid)) return;
      startupTargetTurns.add(work.targetTurn.turnUid);
      startupWork.push(work);
    };
    try {
      this.#unsubscribe = this.#options.repository.observeCommits((commit) => {
        // Replay this commit's envelopes in sequence. A target that failed before
        // issuance released its claim and sits at an earlier sequence, so the
        // range starts at the oldest still-unclaimed Dispatch in this Space —
        // that retry rides a later commit rather than a timer.
        const from = this.#retryFloor.get(commit.spaceUid) ?? commit.firstSequence;
        const committed = this.#workInCommitRange(
          commit.spaceUid,
          from < commit.firstSequence ? from : commit.firstSequence,
          commit.lastSequence,
        );
        for (const work of committed) {
          if (this.#lifecycle === "STARTING") {
            bufferStartupWork(work);
          } else if (this.#lifecycle === "STARTED") {
            this.#enqueue(work);
          }
        }
      });
      for (const space of this.#options.repository.listSpaces()) {
        if (space.status !== SpaceStatus.ACTIVE) continue;
        for (const work of this.#workInCommitRange(space.spaceUid)) {
          bufferStartupWork(work);
        }
      }
      this.#lifecycle = "STARTED";
      startupWork.sort((left, right) =>
        left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0
      );
      for (const work of startupWork) this.#enqueue(work);
    } catch (error) {
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      this.#lifecycle = "STOPPED";
      throw error;
    }
  }

  /** Reconsider only released pre-issuance work after a trusted readiness transition.
   * This is a local wake-up, not authority: every target is re-read and revalidated normally.
   */
  retryPending(): void {
    if (this.#lifecycle !== "STARTED") return;
    const pending: SequencedHostedAgentDispatchWork[] = [];
    for (const [spaceUid, floor] of [...this.#retryFloor]) {
      if (this.#options.repository.findSpace(spaceUid)?.status !== SpaceStatus.ACTIVE) continue;
      pending.push(...this.#workInCommitRange(spaceUid, floor));
    }
    pending.sort((left, right) => left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : 0);
    for (const work of pending) this.#enqueue(work);
  }

  /**
   * Unsubscribes first, then drains. Work committed after `stop()` returns is
   * never observed, while every already-queued execution still finishes
   * durably rather than being abandoned mid-attempt.
   */
  stop(): Promise<void> {
    if (this.#lifecycle === "STOPPED") return Promise.resolve();
    if (this.#lifecycle === "STOPPING") {
      return this.#stopPromise!;
    }
    this.#lifecycle = "STOPPING";
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    const stopPromise = this.#queue.drain().then(() => {
      this.#lifecycle = "STOPPED";
      this.#stopPromise = undefined;
    });
    this.#stopPromise = stopPromise;
    return stopPromise;
  }

  /**
   * Derives pending work from the DispatchCreated ledger envelopes themselves,
   * in ledger sequence and then Dispatch target ordinal.
   *
   * The Space snapshot orders dispatches by `dispatch_uid`, which is uid
   * ordering rather than commit ordering; deriving from it would execute
   * Turns in an order the user never committed.
   */
  #workInCommitRange(
    spaceUid: string,
    fromSequence = 1n,
    throughSequence?: bigint,
  ): readonly SequencedHostedAgentDispatchWork[] {
    const repository = this.#options.repository;
    if (repository.findSpace(spaceUid)?.status !== SpaceStatus.ACTIVE) return [];
    const work: SequencedHostedAgentDispatchWork[] = [];
    for (const envelope of repository.replay(spaceUid, fromSequence)) {
      if (throughSequence !== undefined && envelope.seq > throughSequence) break;
      if (envelope.event.case !== "ledger") continue;
      const event = envelope.event.value.event;
      if (event.case !== "dispatchCreated") continue;
      const created = event.value;
      const dispatch = created.dispatch;
      const inputTurn = created.inputTurn;
      if (dispatch === undefined || inputTurn === undefined) continue;
      const targetsByUid = new Map(
        created.targetTurns.map((turn) => [turn.turnUid, turn]),
      );
      // Dispatch target ordinal, so a multi-target Dispatch is deterministic.
      for (const target of dispatch.targets) {
        const targetTurn = targetsByUid.get(target.turnUid);
        if (targetTurn === undefined) continue;
        if (this.#claimedTurns.has(targetTurn.turnUid)) continue;
        work.push({ dispatch, targetTurn, inputTurn, seq: envelope.seq });
      }
    }
    return work;
  }

  /** Appends to the single global FIFO tail. */
  #enqueue(work: SequencedHostedAgentDispatchWork): void {
    this.#claimedTurns.add(work.targetTurn.turnUid);
    this.#retryFloor.delete(work.targetTurn.spaceUid);
    this.#queue.enqueue(async () => {
      try {
        await this.#execute(work);
      } catch (error) {
        // Diagnostic only: a failure here creates no durable terminal truth.
        try {
          this.#options.onExecutionFailed?.(error, work.targetTurn);
        } catch {
          // Diagnostics must never poison the global execution queue.
        }
      }
    });
  }

  async #execute(work: SequencedHostedAgentDispatchWork): Promise<void> {
    // Re-read durable state at execution time: an earlier queue item, another
    // Host, or a recovery pass may already have advanced this target.
    const repository = this.#options.repository;
    const current = repository
      .snapshot(work.targetTurn.spaceUid).turns
      .find((turn) => turn.turnUid === work.targetTurn.turnUid);
    if (current === undefined || current.status !== TurnStatus.QUEUED) return;
    if (repository.findSpace(work.targetTurn.spaceUid)?.status !== SpaceStatus.ACTIVE) {
      return;
    }
    const execution = repository.findAgentTurnExecution(work.targetTurn.turnUid);
    if (execution === undefined || execution.turn.status !== TurnStatus.QUEUED) return;
    if (execution.currentExecutionLease !== undefined) {
      const retainedSession = repository.findAgentSession(execution.currentExecutionLease.lease.agentSessionUid!);
      if (!dispatchSessionModelMatches(work.dispatch, retainedSession)) return;
      if (!dispatchSessionReasoningEffortMatches(work.dispatch, retainedSession)) return;
      if (execution.currentExecutionLease.state === ExecutionLeaseState.ISSUED) {
        await this.#options.coordinator.execute(
          canonicalProtoBytes(
            ExecutionLeaseSchema,
            execution.currentExecutionLease.lease,
          ),
        );
      }
      return;
    }

    // Everything below is pre-issuance. A throw here leaves no durable effect,
    // so the claim is released and a later commit may retry this same target.
    let leaseFrame: Uint8Array;
    try {
      const intelligence = this.#options.runIntelligenceTurn?.({ ...work, targetTurn: current });
      if (intelligence !== undefined) { if (intelligence instanceof Promise) await intelligence; return; }
      leaseFrame = this.#issue({ ...work, targetTurn: current });
    } catch (error) {
      // Not a permanent wedge: drop the claim so a later commit re-presents the
      // still-QUEUED target. Nothing re-enqueues it in this tick, so a failing
      // signer cannot spin a hot loop.
      this.#claimedTurns.delete(work.targetTurn.turnUid);
      this.#rememberRetryFloor(work);
      throw error;
    }
    if (leaseFrame.byteLength === 0) {
      // No authority was issued. Readiness may change, so retain this target in the
      // existing commit-driven retry range instead of claiming it for the whole process.
      // Do not enqueue here: an unavailable provider must not cause a hot retry loop.
      this.#claimedTurns.delete(work.targetTurn.turnUid);
      this.#rememberRetryFloor(work);
      return;
    }
    // Past issuance the lease is durable. Ownership of the attempt now belongs
    // to the coordinator and durable recovery, so the claim is never released.
    await this.#options.coordinator.execute(leaseFrame);
  }

  /** Keeps the oldest released sequence, so a later commit re-presents it. */
  #rememberRetryFloor(work: SequencedHostedAgentDispatchWork): void {
    const spaceUid = work.targetTurn.spaceUid;
    const existing = this.#retryFloor.get(spaceUid);
    if (existing === undefined || work.seq < existing) {
      this.#retryFloor.set(spaceUid, work.seq);
    }
  }

  /**
   * Validates the prepared policy answer against durable truth and, only if it
   * holds exactly, issues the signed lease. Returns an empty frame when this
   * Host does not serve the target.
   */
  #issue(work: HostedAgentDispatchWork): Uint8Array {
    const repository = this.#options.repository;
    const prepared = this.#options.prepareExecution(work);
    if (prepared === undefined) return new Uint8Array();

    // Durable session truth wins over any proposal for an existing session.
    const durableSession = repository.findAgentSession(
      prepared.agentSession.agentSessionUid,
    );
    const agentSession = durableSession ?? prepared.agentSession;
    if (!dispatchSessionModelMatches(work.dispatch, agentSession)) return new Uint8Array();
    if (!dispatchSessionReasoningEffortMatches(work.dispatch, agentSession)) return new Uint8Array();
    if (!this.#allowedHarnessRefs.has(agentSession.harnessRef)) return new Uint8Array();
    if (
      agentSession.state !== AgentSessionState.STARTING &&
      agentSession.state !== AgentSessionState.READY
    ) {
      return new Uint8Array();
    }
    // Exact coordinates: the session must address precisely this target.
    if (
      agentSession.participantUid !== work.targetTurn.participantUid ||
      agentSession.spaceUid !== work.targetTurn.spaceUid ||
      agentSession.threadUid !== work.targetTurn.threadUid
    ) {
      return new Uint8Array();
    }

    const participant = repository.findParticipant(work.targetTurn.participantUid);
    if (
      participant === undefined ||
      participant.kind !== ParticipantKind.HOSTED_AGENT ||
      participant.agentUid !== agentSession.agentUid ||
      participant.principalUid === undefined ||
      participant.principalUid.length === 0
    ) {
      return new Uint8Array();
    }

    const context = prepared.materializedContext;
    const contextValid = validateHostedContext(context, prepared.contextManifest, work.inputTurn, prepared.contextManifestPromptText);
    if (!contextValid) return new Uint8Array();

    const issuedAt = this.#options.now();
    const defaultExpiresAt = new Date(issuedAt.getTime() + DEFAULT_LEASE_LIFETIME_SECONDS * 1_000);
    const validBefore = repository.executionLeaseBudgetValidBefore(work.targetTurn.turnUid, issuedAt);
    const expiresAt = validBefore !== undefined && validBefore < defaultExpiresAt ? validBefore : defaultExpiresAt;
    const authorityDigest = sha256(
      canonicalProtoBytes(ExecutionAuthoritySchema, prepared.authority),
    );
    const unsigned = create(ExecutionLeaseSchema, {
      executionLeaseUid: this.#options.allocateUid("exl"),
      workerRef: this.#options.workerRef,
      principalUid: participant.principalUid,
      participantUid: agentSession.participantUid,
      agentSessionUid: agentSession.agentSessionUid,
      dispatchUid: work.dispatch.dispatchUid,
      turnUid: work.targetTurn.turnUid,
      executionProfile: prepared.executionProfile,
      contextManifestSha256: prepared.contextManifest.canonicalSha256,
      nonce: sha256(new TextEncoder().encode(
        `${work.dispatch.dispatchUid}/${work.targetTurn.turnUid}`,
      )),
      issuedAt: protoTimestamp(issuedAt, 0),
      expiresAt: protoTimestamp(expiresAt, 0),
      contextManifest: prepared.contextManifest,
      authority: prepared.authority,
      authoritySha256: authorityDigest,
      authorizingGrantUids: [...prepared.authorizingGrantUids],
      purpose: ExecutionLeasePurpose.AGENT_TURN,
      hostSignature: new Uint8Array(),
      materializedContextSha256: sha256(
        canonicalProtoBytes(MaterializedExecutionContextSchema, context),
      ),
    });
    const hostSignature = this.#options.signExecutionLease(concat(
      SIGNING_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, unsigned),
    ));
    if (hostSignature.byteLength !== ED25519_SIGNATURE_BYTES) {
      throw new TypeError(
        "hosted agent dispatch signer returned a malformed lease signature",
      );
    }
    const lease = create(ExecutionLeaseSchema, {
      ...unsigned,
      hostSignature: Uint8Array.from(hostSignature),
    });
    // Atomic: a proposed STARTING session becomes durable exactly here.
    repository.issueAgentTurnExecutionLease(lease, agentSession, context);
    return canonicalProtoBytes(ExecutionLeaseSchema, lease);
  }
}

function protoTimestamp(at: Date, offsetSeconds: number) {
  return {
    $typeName: "google.protobuf.Timestamp" as const,
    seconds: BigInt(Math.floor(at.getTime() / 1_000) + offsetSeconds),
    nanos: 0,
  };
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

function concat(...values: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(values.map((value) => Buffer.from(value)));
}
