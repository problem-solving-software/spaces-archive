import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Ask,
  Grant,
  GrantApproval,
  GrantAuditRecord,
  GrantDenial,
  Turn,
  UsageCaps,
  SecurityProfile,
  UserPresenceAssertion,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateDispatchRequest,
  CreateDispatchResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  AskState,
  GrantAuditKind,
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantResponse,
  RevokeGrantResponse,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
  AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ExecutionLeaseInterruption,
  RequestAgentTurnAskRequest,
  RequestAgentTurnAskResponse,
  AcknowledgeAgentTurnAskResolutionResponse,
  AcknowledgeExecutionLeaseInterruptionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BudgetScopeSchema,
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  BudgetView,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  CreateWorkItemResponse,
  UpdateWorkItemResponse,
  PauseWorkItemRequest,
  PauseWorkItemResponse,
  ResumeWorkItemRequest,
  ResumeWorkItemResponse,
  CancelWorkItemRequest,
  CancelWorkItemResponse,
  StartWorkItemResponse,
  WorkSnapshotRow,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  type GrantCapabilityDeclaration,
  type GrantEvaluatorAuthority,
} from "./grant-evaluator.ts";
import {
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import {
  type ExecutionLeaseInterruptionResult,
} from "./dltypes-group1.ts";

import {
  type RecoverySuccessorCancellationResult,
} from "./w-dltypes-group0-group1.ts";

export interface GrantPageQuery {
  readonly decisions: readonly GrantDecision[];
  readonly includeRevoked: boolean;
  readonly limit: number;
  readonly principalUid?: string;
  readonly participantUid?: string;
  readonly capability?: string;
  readonly spaceUid?: string;
  readonly snapshotSequence?: bigint;
  readonly after?: GrantOrderKey;
}

export interface GrantOrderKey {
  readonly createdAuditSequence: bigint;
  readonly grantUid: string;
}

export interface GrantPage {
  readonly grants: readonly Grant[];
  readonly orders: readonly GrantOrderKey[];
  readonly snapshotSequence: bigint;
  readonly next?: GrantOrderKey;
}

export interface GrantAuditPageQuery {
  readonly kinds: readonly GrantAuditKind[];
  readonly limit: number;
  readonly principalUid?: string;
  readonly capability?: string;
  readonly occurredFromAt?: MessageShape<typeof TimestampSchema>;
  readonly occurredBeforeAt?: MessageShape<typeof TimestampSchema>;
  readonly snapshotSequence?: bigint;
  readonly afterSequence?: bigint;
}

export interface GrantAuditPage {
  readonly records: readonly GrantAuditRecord[];
  readonly snapshotSequence: bigint;
  readonly nextSequence?: bigint;
}

export interface BudgetOrderKey {
  readonly createdSeconds: bigint;
  readonly createdNanos: number;
  readonly budgetUid: string;
}

export interface BudgetPageQuery {
  readonly states: readonly BudgetState[];
  readonly limit: number;
  readonly spaceUid?: string;
  readonly snapshotSequence?: bigint;
  readonly asOf?: MessageShape<typeof TimestampSchema>;
  readonly after?: BudgetOrderKey;
}

export interface BudgetPage {
  readonly budgets: readonly BudgetView[];
  readonly snapshotSequence: bigint;
  readonly asOf: MessageShape<typeof TimestampSchema>;
  readonly next?: BudgetOrderKey;
}

export interface BudgetAuthorizedView {
  readonly scope: MessageShape<typeof BudgetScopeSchema>;
  readonly view: BudgetView;
}

export interface DurableBudgetAskAnswerResult {
  readonly response: AnswerAskResponse;
  readonly envelopes: readonly EventEnvelope[];
  readonly replayed: boolean;
}

export interface DurableAutonomyAskAnswerResult {
  readonly response: AnswerAskResponse;
  readonly envelopes: readonly EventEnvelope[];
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly replayed: boolean;
}

export interface DurableGrantAskAnswerResult {
  readonly response: AnswerAskResponse;
  readonly envelopes: readonly EventEnvelope[];
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly replayed: boolean;
  readonly grantExpiry?: DurableGrantExpiryResult;
}

export type DurableGrantAskAnswerPreparation =
  | {
    readonly case: "replayed";
    readonly result: DurableGrantAskAnswerResult;
  }
  | {
    readonly case: "terminal";
  }
  | {
    readonly case: "pending";
    readonly approval: GrantApproval;
    readonly selectedOptionKey: DurableGrantPromptChoice;
    readonly effectiveValidForMs?: number;
    readonly requiresUserPresence: boolean;
    readonly userPresenceAssertion?: UserPresenceAssertion;
    readonly hostUid: string;
    readonly requiresCandidateGrantUid: boolean;
  };

export interface BudgetConsumedLeaseSupersessionControl {
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly forceAt: MessageShape<typeof TimestampSchema>;
}

export interface BudgetUpdateOptions {
  readonly consumedLeaseSupersessions?:
    readonly BudgetConsumedLeaseSupersessionControl[];
  readonly resolveConsumedLeaseSupersession?:
    (executionLeaseUid: string) =>
      BudgetConsumedLeaseSupersessionControl | undefined;
}

export interface BudgetConsumedLeaseSupersession {
  readonly executionLeaseUid: string;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly invalidationSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly interruption: ExecutionLeaseInterruption;
  readonly interruptionSha256: Uint8Array;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
  readonly supersessionSha256: Uint8Array;
  readonly finalization?: AcknowledgeExecutionLeaseInterruptionResponse;
}

export interface BudgetPreconsumeGenerationTeardownRequest {
  readonly predecessorExecutionLeaseUid: string;
  readonly turnUid: string;
  readonly agentSessionUid: string;
  readonly workerGeneration: bigint;
  readonly predecessorLeaseSha256: Uint8Array;
  readonly invalidationSetSha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
  readonly requestSha256: Uint8Array;
}

export interface BudgetPreconsumeGenerationTeardownReceipt {
  readonly predecessorExecutionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly teardownRequestSha256: Uint8Array;
  readonly nativeProof: Uint8Array;
  readonly nativeProofSha256: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly recordedAt: MessageShape<typeof TimestampSchema>;
  readonly receiptSha256: Uint8Array;
}

export interface BudgetPreconsumeGenerationTeardown {
  readonly request: BudgetPreconsumeGenerationTeardownRequest;
  readonly receipt?: BudgetPreconsumeGenerationTeardownReceipt;
}

export interface BudgetAdmissionRuntimePlan {
  readonly harnessRef: string;
  readonly providerRef: string;
  readonly modelRef: string;
  readonly finiteReservationCaps: UsageCaps;
  readonly pricingBasis?: HostUsagePricingBasis;
  readonly validBefore?: MessageShape<typeof TimestampSchema>;
}

export interface BudgetAdmissionRuntimePolicy {
  readonly revisionSha256: Uint8Array;
  resolveTarget(input: {
    readonly participant: Participant;
    readonly spaceUid: string;
    readonly autonomySessionUid?: string;
    readonly requestedTargetCaps?: UsageCaps;
    readonly requestedAggregateCaps?: UsageCaps;
    readonly admittedAt: MessageShape<typeof TimestampSchema>;
  }): BudgetAdmissionRuntimePlan;
  allocateAggregate?(input: {
    readonly dispatchUid: string;
    readonly requestedAggregateCaps: UsageCaps;
    readonly targets: readonly {
      readonly participant: Participant;
      readonly finiteReservationCaps: UsageCaps;
    }[];
    readonly admittedAt: MessageShape<typeof TimestampSchema>;
  }): readonly {
    readonly participantUid: string;
    readonly caps: UsageCaps;
  }[];
}

export interface BudgetBlockedDispatchIdentity {
  readonly askUid: string;
  readonly controllerParticipantUid: string;
}

export interface HistoricalAsk {
  readonly ask: Ask;
  readonly raisedSequence: bigint;
}

export interface RetiredAgentTurnAskCommit {
  readonly spaceUid: string;
  readonly envelope: EventEnvelope;
  readonly attentionSequence: bigint;
}

export interface DurableGrantAuditCommit {
  readonly hostUid: string;
  readonly firstSequence: bigint;
  readonly lastSequence: bigint;
}

export type DurableGrantAuditCommitListener = (
  commit: DurableGrantAuditCommit) => void;

export interface DurableWorkActor {
  readonly principalUid: string;
  readonly participantUid: string;
  readonly clientUid?: string;
}

export interface DurableWireAskActor extends DurableWorkActor {
  readonly sessionUid: string;
}

export interface DurableWireAskMutationResult<Response> {
  readonly response: Response;
  readonly replayed: boolean;
}

export interface DurableWireAskOwner {
  readonly principalUid: string;
  readonly participantUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
}

export interface DurableWireAskDeadline {
  readonly askUid: string;
  readonly expiresAt: MessageShape<typeof TimestampSchema>;
}

export interface DurableGrantMutationResult {
  readonly response: CreateGrantResponse;
  readonly replayed: boolean;
  readonly created: boolean;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly grantExpiry?: DurableGrantExpiryResult;
}

export type DurableGrantCreationOutcome =
  | {
    readonly case: "created";
    readonly result: DurableGrantMutationResult;
  }
  | {
    readonly case: "denied";
    readonly error: ProtocolError;
    readonly denial: GrantDenial;
    readonly replayed: boolean;
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly grantExpiry?: DurableGrantExpiryResult;
  };

export interface GrantGenerationTeardownRequest {
  readonly grantUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly requestSha256: Uint8Array;
  readonly revocationSha256: Uint8Array;
}

export interface ExecutionLeaseWorkerGenerationSeal {
  readonly workerGeneration: bigint;
  readonly provider?: "openai.codex-app-server" | "anthropic.claude-code";
  readonly seal?: Uint8Array;
  readonly sealSha256?: Uint8Array;
}

export interface GrantGenerationTeardownReceipt
  extends GrantGenerationTeardownRequest {
  readonly nativeProof: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly confirmedAt: MessageShape<typeof TimestampSchema>;
  readonly receiptSha256: Uint8Array;
}

export interface DurableGrantRevocationResult {
  readonly response: RevokeGrantResponse;
  readonly replayed: boolean;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly leaseCutoffs: readonly ExecutionLeaseInterruptionResult[];
  readonly recoverySuccessorCutoffs:
    readonly RecoverySuccessorCancellationResult[];
  readonly pendingGenerationTeardowns:
    readonly GrantGenerationTeardownRequest[];
  readonly precedingExpiry?: DurableGrantExpiryResult;
}

export interface GrantExpiryGenerationTeardownRequest {
  readonly batchSequence: bigint;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly requestSha256: Uint8Array;
  readonly expirySha256: Uint8Array;
}

export interface GrantExpiryGenerationTeardownReceipt
  extends GrantExpiryGenerationTeardownRequest {
  readonly nativeProof: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly confirmedAt: MessageShape<typeof TimestampSchema>;
  readonly receiptSha256: Uint8Array;
}

export interface DurableGrantExpiryResult {
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly expiredGrantUids: readonly string[];
  readonly leaseCutoffs: readonly ExecutionLeaseInterruptionResult[];
  readonly recoverySuccessorCutoffs:
    readonly RecoverySuccessorCancellationResult[];
  readonly pendingGenerationTeardowns:
    readonly GrantExpiryGenerationTeardownRequest[];
}

export interface DurableWorkExecutionIdentity {
  readonly principalUid: string;
  readonly participantUid: string;
}

export interface DurableWorkItemCreationResult {
  readonly response: CreateWorkItemResponse;
  readonly replayed: boolean;
  readonly boardEnvelopes: readonly EventEnvelope[];
}

export interface DurableWorkItemUpdateResult {
  readonly response: UpdateWorkItemResponse;
  readonly replayed: boolean;
  readonly boardEnvelopes: readonly EventEnvelope[];
}

export type DurableScheduledWorkEligibility =
  | "allow"
  | "autonomy_inactive"
  | "policy_denied"
  | "worker_unavailable";

export interface DurableScheduledWorkEvaluationResult {
  readonly attempts: readonly WorkAttempt[];
  readonly dispatchableAttemptUids: readonly string[];
  readonly boardEnvelopes: readonly EventEnvelope[];
}

export interface DurableInitialWorkAttemptResult {
  readonly response: StartWorkItemResponse;
  readonly workItem: WorkItem;
  readonly replayed: boolean;
  readonly boardEnvelopes: readonly EventEnvelope[];
}

export type DurableEligibleManualWorkAttemptOutcome =
  | {
    readonly case: "started";
    readonly result: DurableInitialWorkAttemptResult;
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly grantExpiry?: DurableGrantExpiryResult;
  }
  | {
    readonly case: "denied";
    readonly error: ProtocolError;
    readonly denial: GrantDenial;
    readonly replayed: boolean;
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly grantExpiry?: DurableGrantExpiryResult;
  }
  | {
    readonly case: "prompted";
    readonly ask: Ask;
    readonly error: ProtocolError;
    readonly denial: GrantDenial;
    readonly replayed: boolean;
    readonly spaceLedgerEnvelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence?: bigint;
    readonly grantExpiry?: DurableGrantExpiryResult;
  };

export interface DurableWorkDispatchAllocation {
  readonly dispatchUid: string;
  readonly inputTurnUid: string;
  readonly targetTurnUids: readonly string[];
  readonly budgetAskUid?: string;
  readonly budgetControllerParticipantUid?: string;
}

export interface DurableWorkDispatchAuthorityPolicy {
  /**
   * Immutable revision of the complete security profile, capability registry, Grant evaluator,
   * and owner identity used by this policy instance.
   */
  readonly revisionSha256: Uint8Array;
  authorize(input: {
    readonly request: CreateDispatchRequest;
    readonly workItem: WorkItem;
    readonly workAttempt: WorkAttempt;
    readonly evaluatedAt: MessageShape<typeof TimestampSchema>;
  }): {
    /** Digest of the complete successful evaluation evidence. */
    readonly authorityBindingSha256: Uint8Array;
  };
}

export interface DurableGrantEvaluatorAuthority extends GrantEvaluatorAuthority {
  readonly securityProfile: SecurityProfile;
  readonly capabilityRegistry: readonly GrantCapabilityDeclaration[];
}

export type DurableGrantPromptChoice =
  | "allow_once"
  | "allow_time_window"
  | "allow_always"
  | "deny_once"
  | "deny_always";

export interface DurableGrantPromptCapabilityPolicy {
  readonly capability: string;
  readonly description: string;
  readonly timeoutMs: number;
  readonly defaultValidForMs: number;
  readonly maximumValidForMs: number;
  readonly userPresenceRequiredLevelsByChoice: Readonly<
    Partial<Record<DurableGrantPromptChoice, readonly GrantLevel[]>>
  >;
}

export interface DurableGrantPromptPolicy {
  readonly capabilities: readonly DurableGrantPromptCapabilityPolicy[];
  readonly revisionSha256: Uint8Array;
}

export interface DurableWorkDispatchBindingResult {
  readonly response: CreateDispatchResponse;
  readonly workAttempt: WorkAttempt;
  readonly replayed: boolean;
  readonly ledgerEnvelope?: EventEnvelope;
  readonly boardEnvelope?: EventEnvelope;
}

export interface DurableWorkItemControlResult<
  Response extends
    | PauseWorkItemResponse
    | ResumeWorkItemResponse
    | CancelWorkItemResponse,
> {
  readonly response: Response;
  readonly workAttempt?: WorkAttempt;
  readonly replayed: boolean;
  readonly boardEnvelopes: readonly EventEnvelope[];
}

export interface DurableWorkItemPageQuery {
  readonly spaceUid: string;
  readonly limit: number;
  readonly afterWorkItemUid?: string;
}

export interface DurableWorkItemPage {
  readonly workItems: readonly WorkItem[];
  readonly nextWorkItemUid?: string;
}

export interface DurableWorkAttemptPageQuery {
  readonly spaceUid: string;
  readonly limit: number;
  readonly afterWorkAttemptUid?: string;
}

export interface DurableWorkAttemptPage {
  readonly workAttempts: readonly WorkAttempt[];
  readonly nextWorkAttemptUid?: string;
}

export type DurableWorkSnapshotRowCase = "workItem" | "workAttempt" | "bridge";

export interface DurableWorkSnapshotOrderKey {
  readonly rowCase: DurableWorkSnapshotRowCase;
  readonly uid: string;
}

export interface DurableWorkSnapshotPageQuery {
  readonly spaceUid: string;
  readonly limit: number;
  readonly snapshotSequence?: bigint;
  readonly after?: DurableWorkSnapshotOrderKey;
}

export interface DurableWorkSnapshotPage {
  readonly rows: readonly WorkSnapshotRow[];
  readonly snapshotSequence: bigint;
  readonly next?: DurableWorkSnapshotOrderKey;
}

export type DurableWorkItemControlInput =
  | { readonly action: "pause"; readonly request: PauseWorkItemRequest }
  | { readonly action: "resume"; readonly request: ResumeWorkItemRequest }
  | { readonly action: "cancel"; readonly request: CancelWorkItemRequest };

export interface BudgetStorageLimits {
  readonly maxBudgetsPerHost: number;
  readonly maxBudgetsPerSpace: number;
  readonly maxWarningThresholdCount: number;
  readonly maxBudgetPageSize: number;
}

export interface AskStorageLimits {
  readonly maxPendingAsksPerSpace: number;
  readonly maxPendingAsksHostWide: number;
  readonly maxAskPageSize: number;
}

export interface WorkStorageLimits {
  readonly maxPageSize: number;
  readonly maxWorkItemsPerSpace: number;
  readonly maxActiveAttemptsPerSpace: number;
  readonly maxSchedulesPerSpace: number;
  readonly maxCommandTimeoutMilliseconds: number;
  readonly maxVerificationCommands: number;
  readonly maxCommandResultBytes: number;
  readonly maxMissedRunGraceMilliseconds: number;
}

export interface DurableAgentTurnAskRaiseInput {
  readonly askUid: string;
  readonly workerGeneration: bigint;
  readonly request: RequestAgentTurnAskRequest;
}

export interface DurableAgentTurnAskBinding {
  readonly ask: Ask;
  readonly agentSession: AgentSession;
  readonly runtimeBindingSha256: Uint8Array;
  readonly raisedEnvelope: EventEnvelope;
  readonly replayed: boolean;
}

export interface DurableAgentTurnAskResolutionCandidate {
  readonly askUid: string;
  readonly state:
    | AskState.ANSWERED
    | AskState.EXPIRED
    | AskState.CANCELLED;
  readonly outcome: NonNullable<Ask["resolution"]>["outcome"];
  readonly envelopeParticipantUid?: string;
}

export interface DurableAgentTurnAskAnswerActor extends DurableWorkActor {
  readonly sessionUid: string;
}

export type DurableAgentTurnAskResolutionSource =
  | {
    readonly case: "publicAnswer";
    readonly request: AnswerAskRequest;
    readonly actor: DurableAgentTurnAskAnswerActor;
  }
  | {
    readonly case: "timeout";
    readonly expiryScheduleSha256: Uint8Array;
  };

export interface DurableAgentTurnAskPreparedResolution {
  readonly response: RequestAgentTurnAskResponse;
  readonly replayed: boolean;
  readonly sourceDisposition?: "owned" | "competing";
}

export type DurableAgentTurnAskAnswerClaim =
  | {
    readonly case: "completed";
    readonly response: AnswerAskResponse;
    readonly replayed: true;
  }
  | {
    readonly case: "owned" | "competing";
    readonly prepared: DurableAgentTurnAskPreparedResolution;
  };

export interface DurableAgentTurnAskAcknowledgement {
  readonly response: AcknowledgeAgentTurnAskResolutionResponse;
  readonly replayed: boolean;
}

export interface DurableAgentTurnAskSessionLossCandidate {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly runtimeBindingSha256: Uint8Array;
}

export interface DurableAgentTurnAskSessionLossResult {
  readonly ask: Ask;
  readonly agentSession: AgentSession;
  readonly turn: Turn;
  readonly leaseState: ExecutionLeaseState;
  readonly disposition: "nonresumable" | "resumable";
  readonly committedSpaceLedgerSeq: bigint;
  readonly attentionSequence: bigint;
  readonly replayed: boolean;
}

export interface DurableAskPageQuery {
  readonly spaceUid: string;
  readonly asOfSequence: bigint;
  readonly states: readonly AskState[];
  readonly afterRaisedSequence?: bigint;
  readonly afterAskUid?: string;
  readonly limit: number;
}
