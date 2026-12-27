import type {
  BridgeDeliveryInvocation,
  BridgeDraft,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type { Bridge, BoardEvent } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import type {
  ExecutionLease,
  ExecutionLeasePurpose,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export interface BridgeActor {
  readonly principalUid: string;
  readonly participantUid: string;
  readonly clientUid?: string;
}

export type BridgeAuthorityAction =
  | "read"
  | "write"
  | "sourceRead"
  | "execute"
  | "destinationEffect";

export interface BridgeAuthority {
  authorize(
    action: BridgeAuthorityAction,
    context: {
      readonly actor: BridgeActor;
      readonly bridge?: Bridge;
      readonly draft?: BridgeDraft;
    },
  ): void;
  executionIdentity(
    actor: BridgeActor,
    autonomySessionUid: string,
  ): { readonly principalUid: string; readonly participantUid: string };
  requireActiveAutonomy(autonomySessionUid: string): void;
}

export interface BridgeStreamBoundary {
  readonly lastSequence: bigint;
  readonly retentionFloorSequence: bigint;
}

export interface BridgeEventSource {
  deliveryClass(stream: StreamRef): "lossless" | "lossy" | "snapshot" | undefined;
  validateAddressable(stream: StreamRef, principalUid: string): void;
  boundary(stream: StreamRef, principalUid?: string): BridgeStreamBoundary;
  read(stream: StreamRef, sequence: bigint, principalUid?: string): EventEnvelope | undefined;
  observe?(listener: (stream: StreamRef) => void): () => void;
}

export interface BridgeDeliveryLeaseIssuer {
  issue(
    invocation: BridgeDeliveryInvocation,
    operationInputSha256: Uint8Array,
    subject: {
      readonly principalUid: string;
      readonly participantUid: string;
      readonly autonomySessionUid: string;
      readonly purpose: ExecutionLeasePurpose.BRIDGE_WEBHOOK |
        ExecutionLeasePurpose.BRIDGE_COMMAND;
    },
  ): ExecutionLease;
}

export interface BridgeLeaseExecutor {
  executeLease(
    executionLeaseFrame: Uint8Array,
    signal: AbortSignal,
  ): Promise<void>;
}

export interface BridgeServiceLimits {
  readonly maxPageSize: number;
  readonly maxBridgesPerSpace: number;
  readonly maxFilterValues: number;
  readonly maxPayloadBytes: number;
  readonly maxCommandTimeoutMs: number;
  readonly backoffInitialMs: number;
  readonly backoffMaxMs: number;
}

export class BridgeGrantDeniedError extends Error {
  constructor(readonly action: string) {
    super(`Bridge Grant denied: ${action}`);
    this.name = "BridgeGrantDeniedError";
  }
}

export class BridgeValidationError extends Error {
  constructor(readonly reason: string) {
    super(`Invalid Bridge: ${reason}`);
    this.name = "BridgeValidationError";
  }
}

export class BridgeTransitionError extends Error {
  constructor(readonly reason: string) {
    super(`Bridge transition conflict: ${reason}`);
    this.name = "BridgeTransitionError";
  }
}

export class BridgeSourceGapError extends Error {
  constructor(readonly bridgeUid: string) {
    super(`Bridge source history is unavailable: ${bridgeUid}`);
    this.name = "BridgeSourceGapError";
  }
}

export interface StoredBridgeRow {
  readonly message: Uint8Array;
}

export interface IdempotencyRow {
  readonly request_sha256: Uint8Array;
  readonly response: Uint8Array;
}

export interface LifecycleOutboxRow {
  readonly event_uid: string;
  readonly space_uid: string;
  readonly emitted_at_ms: number;
  readonly participant_uid: string | null;
  readonly event: Uint8Array;
}

export interface StoredBridgeLeaseRow {
  readonly state: number;
  readonly message: Uint8Array;
  readonly invocation: Uint8Array;
  readonly bridge_revision_count: Uint8Array;
  readonly acknowledged_seq: Uint8Array | null;
  readonly consumed_at?: Uint8Array | null;
  readonly worker_generation?: Uint8Array | null;
}

export interface StoredBridgeCompletionRow {
  readonly request: Uint8Array;
  readonly response: Uint8Array;
}

export interface BridgeLifecycleEventSink {
  append(
    eventUid: string,
    spaceUid: string,
    event: BoardEvent,
    participantUid: string | undefined,
    emittedAt: Date,
  ): void;
}

export type MutationListener = (bridgeUid: string) => void;
