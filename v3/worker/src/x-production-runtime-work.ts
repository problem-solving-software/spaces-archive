import {
  clone,
  create,
  equals,
  fromBinary,
  type MessageShape,
} from "@bufbuild/protobuf";

import {
  AnswerCommitMode,
  AskResolutionSchema,
  ContentPartSchema,
  TurnStatus,
  TurnUsageSchema,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  MaterializedExecutionContextSchema,
  type AgentSession,
  type ExecutionLease,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  ReportAgentTurnProgressRequestSchema,
  RequestAgentTurnAskRequestSchema,
  type AgentTurnAskIntent,
  type AgentTurnProgress,
  type AgentTurnProviderBinding,
  type CompleteExecutionLeaseRequest,
  type RequestAgentTurnAskResponse,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ReportUsageRequestSchema,
  type ReportUsageResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  UsageAccountingSource,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  verifySessionAuthSignature,
} from "../../sdk/ts/src/session-auth.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  isPreEffectHarnessFailure,
  type PreEffectHarnessFailure,
} from "./pre-effect-harness-failure.ts";
import {
  HarnessExecutionFailure,
  isHarnessExecutionFailure,
} from "./harness-execution-failure.ts";

import {
  ProductionBridgeDeliveryWorker,
  type BridgeWorkerPolicy,
} from "./bridge-delivery-worker.ts";
import {
  ProductionWorkEffectWorker,
  type WorkEffectWorkerPolicy,
} from "./work-effect-worker.ts";

import {
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  LEASE_SIGNATURE_DOMAIN,
  SHA256_BYTES,
  activeExecution,
  allowedEnvironment,
  applyAcknowledgedProgress,
  concat,
  decodeCanonical,
  equalBytes,
  hex,
  isFinalAskOutcome,
  isOrderedInstant,
  isTypedUid,
  optionalEqualBytes,
  positiveBound,
  publicPreEffectError,
  requireDigest,
  requireNonEmpty,
  requireOperationLive,
  requirePrefixed,
  sameAgentSessionIdentity,
  sameCanonicalLease,
  sameOptionalError,
  sha256,
  successfulCompletion,
  timestampMilliseconds,
  turnUsageAcknowledgesProviderTokens,
  turnUsageComponentwiseAtLeast,
  turnUsageHasNonzeroValue,
  type ActiveExecution,
  type HarnessResult,
  type HarnessRunner,
  type InterruptionCleanupHandler,
  unconfiguredHarness,
  validInterruptionReason,
  validateMaterializedSelection,
  validateProviderSessionShape,
} from "./x-production-runtime-group1.ts";
import { validateNativeLaunchProfile, type NativeProviderStateRefs } from "./native-launch-profile.ts";

export class WorkerRuntimeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "WorkerRuntimeError";
  }
}

export interface WorkerLeaseChannel {
  exchange(request: Uint8Array, signal?: AbortSignal): Uint8Array | Promise<Uint8Array>;
}

export interface WorkerRuntimeOptions {
  readonly workerRef: string;
  readonly hostSigningKey: PublicSigningKey;
  readonly channel: WorkerLeaseChannel;
  readonly harness?: HarnessRunner;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly maximumFrameBytes?: number;
  readonly maximumOutputBytes?: number;
  /** Closed selector supplied only by the native WorkerXPC start posture. */
  readonly nativeProviderStateRefs?: NativeProviderStateRefs;
  readonly bridge?: Omit<
    BridgeWorkerPolicy,
    "workerRef" | "hostSigningKey" | "leaseChannel" | "now"
  >;
  readonly workEffect?: Omit<
    WorkEffectWorkerPolicy,
    "workerRef" | "hostSigningKey" | "leaseChannel" | "now"
  >;
}

export class ProductionWorkerRuntime {
  readonly #consumedLeaseUids = new Set<string>();
  readonly #options: WorkerRuntimeOptions;
  #activeExecution: ActiveExecution | undefined;

  constructor(options: WorkerRuntimeOptions) {
    requireNonEmpty(options.workerRef, "INVALID_WORKER_REF");
    this.#options = options;
  }

  async execute(
    leaseFrame: Uint8Array,
    workerGeneration = 1n,
  ): Promise<CompleteExecutionLeaseRequest> {
    if (workerGeneration < 1n || workerGeneration > 0xffff_ffff_ffff_ffffn) {
      throw new WorkerRuntimeError("INVALID_WORKER_GENERATION");
    }
    if (this.#activeExecution !== undefined) {
      throw new WorkerRuntimeError("WORKER_GENERATION_ACTIVE");
    }
    const maximumFrameBytes = positiveBound(
      this.#options.maximumFrameBytes,
      DEFAULT_MAX_FRAME_BYTES,
      "INVALID_FRAME_BOUND",
    );
    const lease = decodeCanonical(
      ExecutionLeaseSchema,
      leaseFrame,
      maximumFrameBytes,
      "INVALID_EXECUTION_LEASE",
    );
    if (
      lease.purpose === ExecutionLeasePurpose.BRIDGE_WEBHOOK ||
      lease.purpose === ExecutionLeasePurpose.BRIDGE_COMMAND
    ) {
      if (this.#options.bridge === undefined) {
        throw new WorkerRuntimeError("BRIDGE_DELIVERY_RUNTIME_UNAVAILABLE");
      }
      await new ProductionBridgeDeliveryWorker({
        ...this.#options.bridge,
        workerRef: this.#options.workerRef,
        hostSigningKey: this.#options.hostSigningKey,
        leaseChannel: this.#options.channel,
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      }).executeLease(leaseFrame, new AbortController().signal);
      // Bridge terminal truth is the typed field-11 report above; the entrypoint ignores this
      // legacy Agent-Turn-only return value.
      return undefined as never;
    }
    if (
      (
        lease.purpose === ExecutionLeasePurpose.WORK_PRECHECK ||
        lease.purpose === ExecutionLeasePurpose.WORK_VERIFICATION
      ) &&
      lease.workItemUid !== undefined &&
      lease.workAttemptUid !== undefined &&
      lease.agentSessionUid === undefined &&
      lease.turnUid === undefined &&
      lease.bridgeUid === undefined
    ) {
      if (this.#options.workEffect === undefined) {
        throw new WorkerRuntimeError("WORK_EFFECT_RUNTIME_UNAVAILABLE");
      }
      const active = activeExecution(workerGeneration, lease);
      this.#activeExecution = active;
      const execution = new ProductionWorkEffectWorker({
        ...this.#options.workEffect,
        workerRef: this.#options.workerRef,
        hostSigningKey: this.#options.hostSigningKey,
        leaseChannel: this.#options.channel,
        ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      }).executeLease(leaseFrame, active.abortController.signal);
      const cleanup: InterruptionCleanupHandler = async () => {
        try { await execution; } catch { /* interruption owns terminal truth */ }
        return ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED;
      };
      active.cleanupHandler = cleanup;
      active.resolveCleanupHandler(cleanup);
      try {
        await execution;
      } catch (error) {
        if (active.interruptionFrame !== undefined) {
          throw new WorkerRuntimeError("EXECUTION_INTERRUPTED");
        }
        this.#activeExecution = undefined;
        throw error;
      }
      if (active.interruptionFrame !== undefined) {
        throw new WorkerRuntimeError("EXECUTION_INTERRUPTED");
      }
      this.#activeExecution = undefined;
      return undefined as never;
    }
    this.#validateLease(lease);

    const consumeRequest = create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      workerRef: lease.workerRef,
      nonce: lease.nonce,
      hostSignature: lease.hostSignature,
    });
    const consumeFrame = await this.#options.channel.exchange(
      canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        { request: { case: "consume", value: consumeRequest } },
      )),
    );
    const consumeExchange = decodeCanonical(
      WorkerLeaseExchangeResponseSchema,
      consumeFrame,
      maximumFrameBytes,
      "INVALID_CONSUME_RESPONSE",
    );
    if (consumeExchange.response.case !== "consume") {
      throw new WorkerRuntimeError("EXECUTION_LEASE_STATE_CONFLICT");
    }
    const consumeResponse = consumeExchange.response.value;
    if (
      consumeResponse.state !== ExecutionLeaseState.CONSUMED ||
      consumeResponse.lease === undefined ||
      consumeResponse.consumedAt === undefined ||
      consumeResponse.agentSession === undefined ||
      consumeResponse.materializedContext === undefined ||
      consumeResponse.acknowledgedTurn === undefined ||
      !sameCanonicalLease(lease, consumeResponse.lease)
    ) {
      throw new WorkerRuntimeError("EXECUTION_LEASE_STATE_CONFLICT");
    }
    if (this.#consumedLeaseUids.has(lease.executionLeaseUid)) {
      throw new WorkerRuntimeError("EXECUTION_LEASE_REPLAYED");
    }
    this.#consumedLeaseUids.add(lease.executionLeaseUid);
    this.#validateMaterializedContext(
      lease,
      consumeResponse.agentSession,
      consumeResponse.materializedContext,
    );
    validateProviderSessionShape(consumeResponse.agentSession);
    validateNativeLaunchProfile(
      consumeResponse.agentSession,
      this.#options.nativeProviderStateRefs,
    );
    const consumedProviderTurnBinding = consumeResponse.providerTurnBinding;
    if (
      consumedProviderTurnBinding !== undefined &&
      (lease.predecessorExecutionLeaseUid === undefined ||
        consumedProviderTurnBinding.turnUid !== lease.turnUid ||
        consumedProviderTurnBinding.agentSessionUid !== lease.agentSessionUid ||
        consumedProviderTurnBinding.providerSessionRef !==
          consumeResponse.agentSession.providerSessionRef ||
        consumedProviderTurnBinding.providerSessionPersistence !==
          consumeResponse.agentSession.providerSessionPersistence ||
        consumedProviderTurnBinding.providerStateRef !==
          consumeResponse.agentSession.providerStateRef ||
        consumedProviderTurnBinding.providerTurnRef.length === 0 ||
        consumedProviderTurnBinding.establishingExecutionLeaseUid.length === 0 ||
        consumedProviderTurnBinding.boundAt === undefined)
    ) {
      throw new WorkerRuntimeError("PROVIDER_TURN_BINDING_MISMATCH");
    }
    const acknowledgedTurn = consumeResponse.acknowledgedTurn;
    if (
      acknowledgedTurn.turnUid !== lease.turnUid ||
      acknowledgedTurn.dispatchUid !== lease.dispatchUid ||
      acknowledgedTurn.participantUid !== lease.participantUid ||
      acknowledgedTurn.spaceUid !== consumeResponse.agentSession.spaceUid ||
      acknowledgedTurn.threadUid !== consumeResponse.agentSession.threadUid ||
      acknowledgedTurn.status !== TurnStatus.RUNNING
    ) {
      throw new WorkerRuntimeError("ACKNOWLEDGED_TURN_BINDING_MISMATCH");
    }
    this.#requireLive(lease);

    const active = activeExecution(workerGeneration, lease);
    this.#activeExecution = active;

    const maximumOutputBytes = this.#maximumOutputBytes(lease);
    const environment = allowedEnvironment(lease, this.#options.environment ?? {});
    const harness = this.#options.harness ?? unconfiguredHarness;
    let agentSession = consumeResponse.agentSession;
    let acknowledgedProgressSeq = consumeResponse.acknowledgedProgressSeq;
    const acknowledgedParts = acknowledgedTurn.parts.map((part) =>
      clone(ContentPartSchema, part)
    );
    const exchange = async (
      request: MessageShape<typeof WorkerLeaseExchangeRequestSchema>,
      errorCode: string,
      signal?: AbortSignal,
    ) => decodeCanonical(
      WorkerLeaseExchangeResponseSchema,
      await this.#options.channel.exchange(
        canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, request),
        requireOperationLive(signal),
      ),
      maximumFrameBytes,
      errorCode,
    );
    const bindAgentSessionProvider = async (
      providerSessionRef: string,
      idempotencyKey: string,
      providerSessionPersistence: AgentProviderSessionPersistence,
      signal?: AbortSignal,
    ): Promise<AgentSession> => {
      this.#requireLive(lease);
      if (agentSession.providerSessionRef !== undefined) {
        throw new WorkerRuntimeError("PROVIDER_SESSION_ALREADY_BOUND");
      }
      const response = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "bindProvider",
          value: create(BindAgentSessionProviderRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            providerSessionRef,
            idempotencyKey,
            providerSessionPersistence,
          }),
        },
      }), "INVALID_PROVIDER_BIND_RESPONSE", signal);
      if (
        response.response.case !== "bindProvider" ||
        response.response.value.agentSession === undefined ||
        response.response.value.agentSession.agentSessionUid !== lease.agentSessionUid ||
        response.response.value.agentSession.providerSessionRef !== providerSessionRef ||
        response.response.value.agentSession.providerSessionPersistence !==
          providerSessionPersistence ||
        response.response.value.agentSession.providerStateRef !==
          agentSession.providerStateRef ||
        response.response.value.agentSession.harnessRef !== agentSession.harnessRef ||
        response.response.value.agentSession.providerRef !== agentSession.providerRef ||
        response.response.value.agentSession.modelRef !== agentSession.modelRef ||
        response.response.value.agentSession.spaceUid !== agentSession.spaceUid ||
        response.response.value.agentSession.threadUid !== agentSession.threadUid ||
        response.response.value.agentSession.participantUid !== agentSession.participantUid ||
        response.response.value.agentSession.agentUid !== agentSession.agentUid
      ) {
        throw new WorkerRuntimeError("PROVIDER_SESSION_BINDING_MISMATCH");
      }
      validateProviderSessionShape(response.response.value.agentSession);
      agentSession = response.response.value.agentSession;
      return agentSession;
    };
    let providerTurnBinding = consumeResponse.providerTurnBinding;
    const bindAgentTurnProvider = async (
      providerTurnRef: string,
      idempotencyKey: string,
      signal?: AbortSignal,
    ): Promise<AgentTurnProviderBinding> => {
      this.#requireLive(lease);
      if (agentSession.providerSessionRef === undefined) {
        throw new WorkerRuntimeError("PROVIDER_SESSION_NOT_BOUND");
      }
      if (providerTurnBinding !== undefined) {
        throw new WorkerRuntimeError("PROVIDER_TURN_ALREADY_BOUND");
      }
      const response = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "bindTurnProvider",
          value: create(BindAgentTurnProviderRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            providerTurnRef,
            idempotencyKey,
          }),
        },
      }), "INVALID_PROVIDER_TURN_BIND_RESPONSE", signal);
      const binding = response.response.case === "bindTurnProvider"
        ? response.response.value.binding
        : undefined;
      if (
        binding === undefined ||
        binding.turnUid !== lease.turnUid ||
        binding.agentSessionUid !== lease.agentSessionUid ||
        binding.providerSessionRef !== agentSession.providerSessionRef ||
        binding.providerTurnRef !== providerTurnRef ||
        binding.providerSessionPersistence !== agentSession.providerSessionPersistence ||
        binding.providerStateRef !== agentSession.providerStateRef ||
        binding.establishingExecutionLeaseUid !== lease.executionLeaseUid ||
        binding.boundAt === undefined
      ) {
        throw new WorkerRuntimeError("PROVIDER_TURN_BINDING_MISMATCH");
      }
      providerTurnBinding = binding;
      return binding;
    };
    const requestAsk = async (
      intent: AgentTurnAskIntent,
      idempotencyKey: string,
      signal?: AbortSignal,
    ): Promise<RequestAgentTurnAskResponse> => {
      this.#requireLive(lease);
      const response = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "requestAsk",
          value: create(RequestAgentTurnAskRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            acknowledgedProgressSeq,
            intent,
            idempotencyKey,
          }),
        },
      }), "INVALID_AGENT_TURN_ASK_RESPONSE", signal);
      if (response.response.case !== "requestAsk") {
        throw new WorkerRuntimeError("INVALID_AGENT_TURN_ASK_RESPONSE");
      }
      const prepared = response.response.value.preparedResolution;
      // Fail closed: the Host held this Turn across the Ask, so the harness may
      // only resume on a resolution exactly bound to this lease and generation.
      if (
        prepared === undefined ||
        !isTypedUid(prepared.askUid, "ask_") ||
        prepared.executionLeaseUid !== lease.executionLeaseUid ||
        prepared.workerGeneration !== workerGeneration ||
        prepared.deliverySha256.byteLength !== SHA256_BYTES ||
        prepared.runtimeBindingSha256.byteLength !== SHA256_BYTES ||
        // Only IN_PLACE resumes this Turn; FORK_RESUME belongs to a new lease.
        prepared.committedMode !== AnswerCommitMode.IN_PLACE ||
        prepared.resolution === undefined ||
        !isFinalAskOutcome(prepared.state, prepared.resolution) ||
        !isOrderedInstant(prepared.preparedAt, prepared.resolution.resolvedAt)
      ) {
        throw new WorkerRuntimeError("INVALID_AGENT_TURN_ASK_RESPONSE");
      }
      const preparedAnswer = prepared.resolution.outcome.case === "answer"
        ? prepared.resolution.outcome.value
        : undefined;
      if (
        preparedAnswer !== undefined &&
        preparedAnswer.committedMode !== prepared.committedMode
      ) {
        throw new WorkerRuntimeError("INVALID_AGENT_TURN_ASK_RESPONSE");
      }
      // The Host holds the Turn until the Worker acknowledges the exact
      // delivery it was handed, so acknowledgement is part of raising an Ask.
      const acknowledgement = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "acknowledgeAskResolution",
          value: create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
            askUid: prepared.askUid,
            executionLeaseUid: lease.executionLeaseUid,
            deliverySha256: prepared.deliverySha256,
            idempotencyKey: `${idempotencyKey}:ack`,
          }),
        },
      }), "INVALID_AGENT_TURN_ASK_ACKNOWLEDGEMENT", signal);
      if (acknowledgement.response.case !== "acknowledgeAskResolution") {
        throw new WorkerRuntimeError("INVALID_AGENT_TURN_ASK_ACKNOWLEDGEMENT");
      }
      // The acknowledgement is the Host's proof that the resolution committed
      // durably; anything less than exact identity leaves the Turn unproven.
      const acknowledged = acknowledgement.response.value;
      if (
        acknowledged.ask === undefined ||
        // The durable Ask must be the exact one prepared, in the exact state
        // prepared, carrying the exact resolution the Worker is about to apply.
        acknowledged.ask.askUid !== prepared.askUid ||
        acknowledged.ask.state !== prepared.state ||
        acknowledged.ask.resolution === undefined ||
        !equals(AskResolutionSchema, acknowledged.ask.resolution, prepared.resolution) ||
        acknowledged.ask.commitMode !== prepared.committedMode ||
        // Attribution: this Ask must belong to this execution's Space, Thread,
        // Turn, Dispatch, and asking Participant — not merely to some Ask.
        acknowledged.ask.spaceUid !== agentSession.spaceUid ||
        acknowledged.ask.threadUid !== agentSession.threadUid ||
        acknowledged.ask.turnUid !== lease.turnUid ||
        acknowledged.ask.dispatchUid !== lease.dispatchUid ||
        acknowledged.ask.askingParticipantUid !== lease.participantUid ||
        acknowledged.agentSession === undefined ||
        acknowledged.agentSession.agentSessionUid !== lease.agentSessionUid ||
        // The Turn is still held open across the Ask, so the session must still
        // be RUNNING under the identity and provider tuple already bound.
        acknowledged.agentSession.state !== AgentSessionState.RUNNING ||
        !sameAgentSessionIdentity(agentSession, acknowledged.agentSession) ||
        acknowledged.committedSpaceLedgerSeq <= 0n ||
        !isOrderedInstant(prepared.preparedAt, acknowledged.acknowledgedAt)
      ) {
        throw new WorkerRuntimeError("INVALID_AGENT_TURN_ASK_ACKNOWLEDGEMENT");
      }
      return response.response.value;
    };
    const reportProgress = async (
      progress: AgentTurnProgress,
      signal?: AbortSignal,
    ): Promise<bigint> => {
      this.#requireLive(lease);
      if (agentSession.providerSessionRef === undefined) {
        throw new WorkerRuntimeError("PROVIDER_SESSION_NOT_BOUND");
      }
      const nextProgressSeq = acknowledgedProgressSeq + 1n;
      const response = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "reportProgress",
          value: create(ReportAgentTurnProgressRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            progressSeq: nextProgressSeq,
            progress: create(AgentTurnProgressSchema, progress),
          }),
        },
      }), "INVALID_PROGRESS_RESPONSE", signal);
      if (
        response.response.case !== "reportProgress" ||
        response.response.value.acknowledgedProgressSeq !== nextProgressSeq
      ) {
        throw new WorkerRuntimeError("PROGRESS_ACKNOWLEDGEMENT_MISMATCH");
      }
      applyAcknowledgedProgress(lease.turnUid!, acknowledgedParts, progress);
      acknowledgedProgressSeq = nextProgressSeq;
      return nextProgressSeq;
    };
    let lastAcknowledgedLeaseUsage = create(TurnUsageSchema);
    let lastAcknowledgedTurnUsage = create(TurnUsageSchema);
    let usageStopRequired = false;
    const requireProviderEffectAllowed = (): void => {
      this.#requireLive(lease);
      if (usageStopRequired) {
        throw new WorkerRuntimeError("EXECUTION_USAGE_STOP_REQUIRED");
      }
    };
    const reportProviderUsage = async (
      leaseCumulativeUsage: TurnUsage,
      idempotencyKey: string,
      sourceEvidenceSha256: Uint8Array,
      signal?: AbortSignal,
    ): Promise<ReportUsageResponse> => {
      const settlementAfterRevocation = active.interruptionFrame !== undefined;
      if (settlementAfterRevocation) {
        if (!active.usageSettlementOpen || active.usageSettlementAttempted) {
          throw new WorkerRuntimeError("PROVIDER_USAGE_SETTLEMENT_NOT_AVAILABLE");
        }
        active.usageSettlementAttempted = true;
      } else {
        this.#requireLive(lease);
      }
      if (
        lease.authority?.obligations?.reportUsage !== true ||
        providerTurnBinding === undefined
      ) {
        throw new WorkerRuntimeError("PROVIDER_USAGE_AUTHORITY_MISSING");
      }
      if (
        idempotencyKey.length === 0 ||
        new TextEncoder().encode(idempotencyKey).byteLength > 128 ||
        sourceEvidenceSha256.byteLength !== SHA256_BYTES ||
        !turnUsageComponentwiseAtLeast(
          leaseCumulativeUsage,
          lastAcknowledgedLeaseUsage,
        )
      ) {
        throw new WorkerRuntimeError("INVALID_PROVIDER_USAGE_REPORT");
      }
      const response = await exchange(create(WorkerLeaseExchangeRequestSchema, {
        request: {
          case: "reportUsage",
          value: create(ReportUsageRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            leaseCumulativeUsage,
            sourceEvidenceSha256,
            settlementAfterRevocation,
            idempotencyKey,
          }),
        },
      }), "INVALID_USAGE_RESPONSE", signal);
      const value = response.response.case === "reportUsage"
        ? response.response.value
        : undefined;
      const attribution = value?.attribution;
      const locallyAtCap = lease.authority.resources?.maximumTokenCount !== undefined &&
        leaseCumulativeUsage.promptTokenCount +
            leaseCumulativeUsage.completionTokenCount >=
          lease.authority.resources.maximumTokenCount;
      const acknowledgedCost = attribution?.cumulativeUsage?.cost;
      const maximumCost = lease.authority.resources?.maximumCost;
      const validAcknowledgedCost = acknowledgedCost === undefined
        ? attribution?.costSource === undefined &&
          (
            maximumCost === undefined ||
            !turnUsageHasNonzeroValue(leaseCumulativeUsage)
          )
        : attribution?.costSource === UsageAccountingSource.HOST_ESTIMATED &&
          /^[A-Z]{3}$/.test(acknowledgedCost.currencyRef) &&
          acknowledgedCost.amountMicros >= 0n &&
          (
            lastAcknowledgedTurnUsage.cost === undefined ||
            (
              lastAcknowledgedTurnUsage.cost.currencyRef ===
                acknowledgedCost.currencyRef &&
              lastAcknowledgedTurnUsage.cost.amountMicros <=
                acknowledgedCost.amountMicros
            )
          ) &&
          (
            maximumCost === undefined ||
            maximumCost.currencyRef === acknowledgedCost.currencyRef
          );
      if (
        value === undefined ||
        attribution === undefined ||
        attribution.executionLeaseUid !== lease.executionLeaseUid ||
        attribution.turnUid !== lease.turnUid ||
        attribution.spaceUid !== agentSession.spaceUid ||
        attribution.threadUid !== agentSession.threadUid ||
        attribution.participantUid !== lease.participantUid ||
        attribution.dispatchUid !== lease.dispatchUid ||
        attribution.autonomySessionUid !== lease.autonomySessionUid ||
        attribution.providerRef !== agentSession.providerRef ||
        attribution.modelRef !== agentSession.modelRef ||
        attribution.usageRevisionCount === 0 ||
        attribution.terminal ||
        attribution.occurredAt === undefined ||
        attribution.accountedAt === undefined ||
        attribution.tokenSource !== UsageAccountingSource.PROVIDER_REPORTED ||
        attribution.cumulativeUsage === undefined ||
        !validAcknowledgedCost ||
        !turnUsageAcknowledgesProviderTokens(
          attribution.cumulativeUsage,
          leaseCumulativeUsage,
        ) ||
        !optionalEqualBytes(
          attribution.sourceEvidenceSha256,
          sourceEvidenceSha256,
        ) ||
        (settlementAfterRevocation && !value.stopRequired) ||
        (locallyAtCap && !value.stopRequired)
      ) {
        throw new WorkerRuntimeError("PROVIDER_USAGE_ACKNOWLEDGEMENT_MISMATCH");
      }
      lastAcknowledgedLeaseUsage = clone(
        TurnUsageSchema,
        leaseCumulativeUsage,
      );
      lastAcknowledgedTurnUsage = clone(
        TurnUsageSchema,
        attribution.cumulativeUsage,
      );
      usageStopRequired ||= value.stopRequired;
      return value;
    };
    let result: HarnessResult | undefined;
    let preEffectFailure: PreEffectHarnessFailure | undefined;
    let harnessFailure: HarnessExecutionFailure | undefined;
    try {
      result = await harness({
        lease,
        agentSession,
        materializedContext: consumeResponse.materializedContext,
        environment,
        maximumOutputBytes,
        acknowledgedProgressSeq,
        ...(providerTurnBinding === undefined ? {} : { providerTurnBinding }),
        interruptionSignal: active.abortController.signal,
        registerInterruptionCleanup: (handler) => {
          if (active.cleanupHandler !== undefined) {
            throw new WorkerRuntimeError("INTERRUPTION_CLEANUP_ALREADY_REGISTERED");
          }
          active.cleanupHandler = handler;
          active.resolveCleanupHandler(handler);
        },
        requireLeaseLive: () => this.#requireLive(lease),
        requireProviderEffectAllowed,
        bindAgentSessionProvider,
        bindAgentTurnProvider,
        reportProgress,
        requestAsk,
        reportProviderUsage,
      });
    } catch (error) {
      if (active.interruptionFrame !== undefined) {
        throw new WorkerRuntimeError("EXECUTION_INTERRUPTED");
      }
      if (isHarnessExecutionFailure(error)) {
        harnessFailure = error;
      } else {
        if (!isPreEffectHarnessFailure(error)) throw error;
        if (
          agentSession.providerSessionRef !== undefined ||
          providerTurnBinding !== undefined ||
          acknowledgedProgressSeq !== 0n ||
          acknowledgedParts.length !== 0
        ) {
          throw new WorkerRuntimeError("PRE_EFFECT_FAILURE_PROOF_INVALID");
        }
        preEffectFailure = error;
      }
      if (active.cleanupHandler === undefined) {
        const noEffectCleanup: InterruptionCleanupHandler = () =>
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
        active.cleanupHandler = noEffectCleanup;
        active.resolveCleanupHandler(noEffectCleanup);
      }
    }
    if (active.interruptionFrame !== undefined) {
      throw new WorkerRuntimeError("EXECUTION_INTERRUPTED");
    }
    this.#requireLive(lease);
    const failure = harnessFailure ?? preEffectFailure;
    const completion = failure === undefined
      ? successfulCompletion(result!, acknowledgedParts, maximumOutputBytes)
      : create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.FAILED,
        finalParts: acknowledgedParts,
        error: harnessFailure === undefined
          ? publicPreEffectError(
            preEffectFailure!,
            agentSession.harnessRef,
            agentSession.agentSessionUid,
          )
          : harnessFailure.protocolError(
            agentSession.harnessRef,
            agentSession.agentSessionUid,
          ),
      });
    const usage = failure === undefined
      ? result!.finalLeaseCumulativeUsage === undefined
        ? create(TurnUsageSchema)
        : clone(TurnUsageSchema, result!.finalLeaseCumulativeUsage)
      : clone(TurnUsageSchema, lastAcknowledgedLeaseUsage);
    if (
      failure === undefined &&
      !turnUsageComponentwiseAtLeast(usage, create(TurnUsageSchema))
    ) {
      throw new WorkerRuntimeError("INVALID_FINAL_PROVIDER_USAGE");
    }
    if (
      failure === undefined &&
      lease.authority?.obligations?.reportUsage === true &&
      (
        turnUsageHasNonzeroValue(usage) ||
        turnUsageHasNonzeroValue(lastAcknowledgedLeaseUsage)
      ) &&
      !equals(TurnUsageSchema, usage, lastAcknowledgedLeaseUsage)
    ) {
      throw new WorkerRuntimeError(
        "FINAL_PROVIDER_USAGE_NOT_ACKNOWLEDGED",
      );
    }
    const expectedTerminalUsage =
      lease.authority?.obligations?.reportUsage === true &&
        turnUsageHasNonzeroValue(lastAcknowledgedLeaseUsage)
        ? lastAcknowledgedTurnUsage
        : usage;
    const completionBytes = canonicalProtoBytes(
      AgentTurnCompletionSchema,
      completion,
    );
    if (failure === undefined && completionBytes.byteLength > maximumOutputBytes) {
      throw new WorkerRuntimeError("EXECUTION_OUTPUT_LIMIT_EXCEEDED");
    }
    const completeRequest = create(CompleteExecutionLeaseRequestSchema, {
      executionLeaseUid: lease.executionLeaseUid,
      resultSha256: sha256(completionBytes),
      agentTurn: completion,
      finalLeaseCumulativeUsage: usage,
      idempotencyKey: `complete:${lease.executionLeaseUid}`,
      finalProgressSeq: acknowledgedProgressSeq,
    });
    this.#requireLive(lease);
    const completeResponseFrame = await this.#options.channel.exchange(
      canonicalProtoBytes(WorkerLeaseExchangeRequestSchema, create(
        WorkerLeaseExchangeRequestSchema,
        { request: { case: "complete", value: completeRequest } },
      )),
    );
    const completeExchange = decodeCanonical(
      WorkerLeaseExchangeResponseSchema,
      completeResponseFrame,
      maximumFrameBytes,
      "INVALID_COMPLETE_RESPONSE",
    );
    if (completeExchange.response.case !== "complete") {
      throw new WorkerRuntimeError("EXECUTION_LEASE_STATE_CONFLICT");
    }
    const completeResponse = completeExchange.response.value;
    if (
      completeResponse.state !== ExecutionLeaseState.COMPLETED ||
      completeResponse.lease === undefined ||
      !sameCanonicalLease(lease, completeResponse.lease) ||
      completeResponse.turn === undefined ||
      completeResponse.turn.turnUid !== lease.turnUid ||
      completeResponse.turn.status !== completion.terminalStatus ||
      completeResponse.turn.parts.length !== completion.finalParts.length ||
      completeResponse.turn.parts.some((part, index) =>
        !equals(ContentPartSchema, part, completion.finalParts[index]!)
      ) ||
      !sameOptionalError(completeResponse.turn.error, completion.error) ||
      completeResponse.turn.usage === undefined ||
      !equals(
        TurnUsageSchema,
        completeResponse.turn.usage,
        expectedTerminalUsage,
      ) ||
      completeResponse.agentSession === undefined ||
      completeResponse.agentSession.agentSessionUid !== lease.agentSessionUid ||
      completeResponse.agentSession.state !== AgentSessionState.READY ||
      completeResponse.agentSession.lastError !== undefined ||
      !sameAgentSessionIdentity(agentSession, completeResponse.agentSession) ||
      completeResponse.committedSpaceLedgerSeq === undefined ||
      completeResponse.committedSpaceLedgerSeq === 0n
    ) {
      throw new WorkerRuntimeError("EXECUTION_LEASE_STATE_CONFLICT");
    }
    this.#activeExecution = undefined;
    return completeRequest;
  }

  /** Latches exact independent control and emits an ack only after harness cleanup. */
  async interrupt(generation: bigint, controlFrame: Uint8Array): Promise<Uint8Array> {
    const active = this.#activeExecution;
    if (active === undefined || generation !== active.generation) {
      throw new WorkerRuntimeError("WORKER_GENERATION_MISMATCH");
    }
    const control = decodeCanonical(
      ExecutionLeaseInterruptionSchema,
      controlFrame,
      positiveBound(
        this.#options.maximumFrameBytes,
        DEFAULT_MAX_FRAME_BYTES,
        "INVALID_FRAME_BOUND",
      ),
      "INVALID_EXECUTION_INTERRUPTION",
    );
    if (
      control.workerGeneration !== generation ||
      control.lease === undefined ||
      !sameCanonicalLease(active.lease, control.lease) ||
      control.forceAt === undefined ||
      !validInterruptionReason(control.state, control.reasonRef)
    ) {
      throw new WorkerRuntimeError("EXECUTION_INTERRUPTION_BINDING_MISMATCH");
    }
    if (active.interruptionFrame !== undefined) {
      if (!equalBytes(active.interruptionFrame, controlFrame)) {
        throw new WorkerRuntimeError("EXECUTION_INTERRUPTION_CONFLICT");
      }
      return new Uint8Array(await active.acknowledgement!);
    }

    active.interruptionFrame = new Uint8Array(controlFrame);
    active.abortController.abort(control);
    active.acknowledgement = (async () => {
      const handler = active.cleanupHandler ?? await active.cleanupHandlerReady;
      active.usageSettlementOpen = true;
      let disposition: ExecutionInterruptionCleanupDisposition;
      try {
        disposition = await handler(control);
      } finally {
        active.usageSettlementOpen = false;
      }
      if (
        disposition !== ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED &&
        disposition !== ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED
      ) {
        throw new WorkerRuntimeError("INVALID_INTERRUPTION_CLEANUP_DISPOSITION");
      }
      const digest = sha256(active.interruptionFrame!);
      return canonicalProtoBytes(
        WorkerLeaseExchangeRequestSchema,
        create(WorkerLeaseExchangeRequestSchema, {
          request: {
            case: "acknowledgeInterruption",
            value: create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
              executionLeaseUid: active.lease.executionLeaseUid,
              interruptionSha256: digest,
              idempotencyKey: `worker-interrupt:${generation}:${hex(digest)}`,
              cleanupDisposition: disposition,
            }),
          },
        }),
      );
    })();
    return new Uint8Array(await active.acknowledgement);
  }

  confirmInterruption(generation: bigint, responseFrame: Uint8Array): void {
    const active = this.#activeExecution;
    if (
      active === undefined || generation !== active.generation ||
      active.interruptionFrame === undefined || active.acknowledgement === undefined
    ) {
      throw new WorkerRuntimeError("EXECUTION_INTERRUPTION_NOT_ACTIVE");
    }
    const exchange = decodeCanonical(
      WorkerLeaseExchangeResponseSchema,
      responseFrame,
      positiveBound(
        this.#options.maximumFrameBytes,
        DEFAULT_MAX_FRAME_BYTES,
        "INVALID_FRAME_BOUND",
      ),
      "INVALID_INTERRUPTION_RESPONSE",
    );
    if (exchange.response.case !== "acknowledgeInterruption") {
      throw new WorkerRuntimeError("INVALID_INTERRUPTION_RESPONSE");
    }
    const response = create(
      AcknowledgeExecutionLeaseInterruptionResponseSchema,
      exchange.response.value,
    );
    const control = fromBinary(ExecutionLeaseInterruptionSchema, active.interruptionFrame);
    const workEffect = active.lease.purpose === ExecutionLeasePurpose.WORK_PRECHECK ||
      active.lease.purpose === ExecutionLeasePurpose.WORK_VERIFICATION;
    if (
      response.lease === undefined || !sameCanonicalLease(active.lease, response.lease) ||
      response.state !== control.state ||
      (workEffect
        ? response.workAttempt === undefined ||
          response.workAttempt.workAttemptUid !== active.lease.workAttemptUid ||
          response.turn !== undefined || response.agentSession !== undefined ||
          response.committedSpaceLedgerSeq !== undefined
        : response.turn === undefined ||
          response.turn.turnUid !== active.lease.turnUid || response.agentSession === undefined ||
          response.agentSession.agentSessionUid !== active.lease.agentSessionUid ||
          response.committedSpaceLedgerSeq === 0n)
    ) {
      throw new WorkerRuntimeError("EXECUTION_INTERRUPTION_BINDING_MISMATCH");
    }
    this.#activeExecution = undefined;
  }

  #validateMaterializedContext(
    lease: ExecutionLease,
    session: AgentSession,
    context: MaterializedExecutionContext,
  ): void {
    const bytes = canonicalProtoBytes(MaterializedExecutionContextSchema, context);
    const maximumContextBytes = lease.authority?.resources?.maximumContextBytes;
    if (
      lease.materializedContextSha256 === undefined ||
      lease.materializedContextSha256.byteLength !== SHA256_BYTES ||
      !equalBytes(lease.materializedContextSha256, sha256(bytes)) ||
      maximumContextBytes === undefined ||
      maximumContextBytes <= 0n ||
      BigInt(bytes.byteLength) > maximumContextBytes ||
      session.agentSessionUid !== lease.agentSessionUid ||
      session.participantUid !== lease.participantUid ||
      context.turns.some((turn) =>
        turn.spaceUid !== session.spaceUid || turn.threadUid !== session.threadUid
      )
    ) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    const manifestUids = new Set([
      ...(lease.contextManifest?.turnUids ?? []),
      ...(lease.contextManifest?.selectedTurns.map(({ turnUid }) => turnUid) ?? []),
    ]);
    if (
      manifestUids.size !== context.turns.length ||
      context.turns.some((turn) => !manifestUids.has(turn.turnUid))
    ) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    validateMaterializedSelection(lease, context);
  }

  #validateLease(lease: ExecutionLease): void {
    requirePrefixed(lease.executionLeaseUid, "exl_", "INVALID_EXECUTION_LEASE_UID");
    requirePrefixed(lease.principalUid, "pri_", "INVALID_PRINCIPAL_UID");
    requirePrefixed(lease.participantUid, "prt_", "INVALID_PARTICIPANT_UID");
    if (lease.workerRef !== this.#options.workerRef) {
      throw new WorkerRuntimeError("EXECUTION_WORKER_BINDING_MISMATCH");
    }
    if (
      lease.purpose !== ExecutionLeasePurpose.AGENT_TURN ||
      lease.agentSessionUid === undefined ||
      lease.dispatchUid === undefined ||
      lease.turnUid === undefined ||
      lease.workAttemptUid !== undefined ||
      lease.bridgeUid !== undefined ||
      lease.operationInputSha256 !== undefined
    ) {
      throw new WorkerRuntimeError("EXECUTION_LEASE_PURPOSE_MISMATCH");
    }
    requirePrefixed(lease.agentSessionUid, "ags_", "INVALID_AGENT_SESSION_UID");
    requirePrefixed(lease.dispatchUid, "dsp_", "INVALID_DISPATCH_UID");
    requirePrefixed(lease.turnUid, "trn_", "INVALID_TURN_UID");
    if (lease.predecessorExecutionLeaseUid !== undefined) {
      requirePrefixed(
        lease.predecessorExecutionLeaseUid,
        "exl_",
        "INVALID_PREDECESSOR_EXECUTION_LEASE_UID",
      );
    }
    if (lease.nonce.byteLength < SHA256_BYTES) {
      throw new WorkerRuntimeError("INVALID_EXECUTION_NONCE");
    }
    if (lease.contextManifest === undefined) {
      throw new WorkerRuntimeError("MISSING_CONTEXT_MANIFEST");
    }
    const manifest = lease.contextManifest;
    const manifestDigest = sha256(canonicalProtoBytes(
      ContextManifestSchema,
      create(ContextManifestSchema, {
        ...manifest,
        canonicalSha256: new Uint8Array(),
      }),
    ));
    requireDigest(manifest.canonicalSha256, manifestDigest, "CONTEXT_MANIFEST_DIGEST_MISMATCH");
    requireDigest(lease.contextManifestSha256, manifestDigest, "CONTEXT_MANIFEST_DIGEST_MISMATCH");

    const authority = lease.authority ?? create(ExecutionAuthoritySchema);
    const authorityDigest = sha256(canonicalProtoBytes(ExecutionAuthoritySchema, authority));
    requireDigest(lease.authoritySha256, authorityDigest, "EXECUTION_AUTHORITY_DIGEST_MISMATCH");
    this.#requireLive(lease);

    const clearedLease = create(ExecutionLeaseSchema, {
      ...lease,
      hostSignature: new Uint8Array(),
    });
    const signingPayload = concat(
      LEASE_SIGNATURE_DOMAIN,
      canonicalProtoBytes(ExecutionLeaseSchema, clearedLease),
    );
    if (!verifySessionAuthSignature(
      this.#options.hostSigningKey,
      signingPayload,
      lease.hostSignature,
    )) {
      throw new WorkerRuntimeError("INVALID_EXECUTION_LEASE_SIGNATURE");
    }
  }

  #requireLive(lease: ExecutionLease): void {
    if (lease.issuedAt === undefined || lease.expiresAt === undefined) {
      throw new WorkerRuntimeError("INVALID_EXECUTION_LEASE_TIME");
    }
    const issuedAt = timestampMilliseconds(lease.issuedAt.seconds, lease.issuedAt.nanos);
    const expiresAt = timestampMilliseconds(lease.expiresAt.seconds, lease.expiresAt.nanos);
    const now = (this.#options.now ?? (() => new Date()))().getTime();
    if (issuedAt > now || expiresAt <= issuedAt) {
      throw new WorkerRuntimeError("INVALID_EXECUTION_LEASE_TIME");
    }
    if (expiresAt <= now) {
      throw new WorkerRuntimeError("EXECUTION_LEASE_EXPIRED");
    }
  }

  #maximumOutputBytes(lease: ExecutionLease): number {
    const processBound = positiveBound(
      this.#options.maximumOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      "INVALID_OUTPUT_BOUND",
    );
    const signed = lease.authority?.resources?.maximumOutputBytes;
    if (signed === undefined) return processBound;
    if (signed <= 0n || signed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new WorkerRuntimeError("INVALID_OUTPUT_BOUND");
    }
    return Math.min(processBound, Number(signed));
  }
}
