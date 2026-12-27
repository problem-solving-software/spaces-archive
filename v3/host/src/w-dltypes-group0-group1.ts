import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Annotation,
  ReadCursor,
  SpaceLedgerEvent,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  SetAnnotationResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  BeginPttResponse,
  CommitPttResponse,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ExecutionLeaseInterruption,
  AcknowledgeExecutionLeaseInterruptionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  type HistoricalDispatch,
  type HistoricalTurnView,
} from "./dltypes-group1.ts";

import {
  type BudgetPreconsumeGenerationTeardown,
  type HistoricalAsk,
} from "./w-dltypes-group0-group0.ts";

export type SQLiteBlob = Uint8Array<ArrayBufferLike>;

export interface AccountingCapSiblingSuspension {
  readonly executionLeaseUid: string;
  readonly triggerExecutionLeaseUid?: string;
  readonly triggerIntelligenceTurnUid?: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerTurnUid: string;
  readonly triggerRevisionCount: number;
  readonly dispatchUid: string;
  readonly priorLeaseState:
    | ExecutionLeaseState.ISSUED
    | ExecutionLeaseState.CONSUMED;
  readonly workerGeneration?: bigint;
  readonly interruption?: ExecutionLeaseInterruption;
  readonly interruptionSha256?: Uint8Array;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
  readonly suspensionSha256: Uint8Array;
  readonly pendingGenerationTeardown?: BudgetPreconsumeGenerationTeardown;
  readonly finalization?: AcknowledgeExecutionLeaseInterruptionResponse;
}

export interface RecoverySuccessorCancellationResult {
  readonly lease: ExecutionLease;
  readonly state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED;
  readonly turn: Turn;
  readonly agentSession: AgentSession;
  readonly committedSpaceLedgerSeq: bigint;
  readonly cleanupProofSha256: Uint8Array;
  readonly cancellationRequestSha256: Uint8Array;
  readonly pendingWorkerGeneration?: bigint;
  readonly pendingGenerationTeardownConfirmed: boolean;
  readonly replayed: boolean;
  readonly envelope?: EventEnvelope;
  readonly attentionSequence?: bigint;
}

export interface RecoverySuccessorPendingGenerationTeardown {
  readonly successorExecutionLeaseUid: string;
  readonly cancellationRequestSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly nativeProof?: Uint8Array;
  readonly observedAt?: MessageShape<typeof TimestampSchema>;
  readonly confirmedAt?: MessageShape<typeof TimestampSchema>;
  readonly receiptSha256?: Uint8Array;
}

export interface DurableIdempotencyKey {
  readonly principalUid: string;
  readonly method: string;
  readonly key: string;
  readonly requestBytes: Uint8Array;
}

export interface IdempotentBeginPttResult {
  readonly response: BeginPttResponse;
  readonly replayed: boolean;
}

export interface IdempotentCommitPttResult {
  readonly response: CommitPttResponse;
  readonly envelope?: EventEnvelope;
  readonly envelopes?: readonly EventEnvelope[];
  readonly replayed: boolean;
}

export interface DurableAnnotationUpdateResult {
  readonly response: SetAnnotationResponse;
  readonly envelope?: EventEnvelope;
}

export interface DurableConversationProjection {
  readonly turns: readonly HistoricalTurnView[];
  readonly dispatches: readonly HistoricalDispatch[];
  readonly annotations: readonly Annotation[];
  readonly asks: readonly HistoricalAsk[];
  readonly asOfSequence: bigint;
}

export interface DurableLedgerAppend {
  readonly event: SpaceLedgerEvent;
  readonly participantUid?: string;
  readonly emittedAt?: Date;
}

export interface DurableLedgerCommit {
  readonly spaceUid: string;
  readonly firstSequence: bigint;
  readonly lastSequence: bigint;
}

export type DurableLedgerCommitListener = (commit: DurableLedgerCommit) => void;

export interface DurableReadCursorUpdateResult {
  readonly cursor: ReadCursor;
  readonly attentionSequence: bigint;
  readonly changed: boolean;
}

export type DurableAuthorityExpiryDeadline =
  | {
    readonly source: "autonomySession";
    readonly authorityUid: string;
    readonly expiresAt: MessageShape<typeof TimestampSchema>;
  }
  | {
    readonly source: "grant";
    readonly authorityUid: string;
    readonly expiresAt: MessageShape<typeof TimestampSchema>;
  };

export interface DurableStreamBoundary {
  readonly lastSequence: bigint;
  readonly retentionFloorSequence: bigint;
}
