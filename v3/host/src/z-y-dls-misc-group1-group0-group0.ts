import {
  clone,
  create,
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Thread,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateThreadRequest,
  RegenerateTurnRequest,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateThreadRequestSchema,
  RegenerateTurnRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  BeginPttRequestSchema,
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  AnnotationKind,
  MonetaryAmountSchema,
  ThreadStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentTurnProviderSessionDisposition,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import type {
  MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import {
  DurableLedgerInvariantError,
  INTERRUPTION_EXPIRED_REASONS,
  INTERRUPTION_REVOKED_REASONS,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  requireNoWiderUsageCaps,
} from "./durable-ledger-support-usage.ts";
import {
  bytesEqual,
  compareTimestamps,
  digestLengthFramed,
  encodeSequence,
  timestampDate,
  timestampScalar,
  validUnicodeScalars,
} from "./dls-misc-group2.ts";

export interface PrincipalAuthorizationMirrorRow {
  readonly seq: number;
  readonly host_uid: string;
  readonly principal_uid: string;
  readonly principal_message: SQLiteBlob;
  readonly local_owner: number;
  readonly disabled_at_ms: number | null;
  readonly kind: string;
  readonly previous_digest_sha256: SQLiteBlob;
  readonly row_digest_sha256: SQLiteBlob;
  readonly committed_at_ms: number;
}

export interface ProjectedTurn {
  readonly createdSequence: bigint;
  readonly createdOrdinal: number;
  turn: Turn;
}

export interface AgentTurnExecutionDatabaseRow {
  turn_uid: string;
  agent_session_uid: string;
  current_execution_lease_uid: string;
  materialized_context_sha256: SQLiteBlob;
  materialized_context: SQLiteBlob;
  last_progress_seq: SQLiteBlob;
}

export interface ProviderTerminalReceiptRow {
  readonly agent_session_uid: string;
  readonly predecessor_execution_lease_uid: string;
  readonly harness_ref: string;
  readonly provider_ref: string;
  readonly provider_session_ref: string;
  readonly provider_turn_ref: string;
  readonly provider_turn_binding_sha256: SQLiteBlob;
  readonly terminal_source: number;
  readonly terminal_outcome: number;
  readonly session_disposition: number;
  readonly validator_ref: string;
  readonly evidence_schema_sha256: SQLiteBlob;
  readonly evidence_sha256: SQLiteBlob;
  readonly evidence: SQLiteBlob;
  readonly observed_at: SQLiteBlob;
  readonly recorded_at: SQLiteBlob;
  readonly idempotency_key: string;
  readonly request_sha256: SQLiteBlob;
  readonly request: SQLiteBlob;
  readonly receipt_sha256: SQLiteBlob;
  readonly receipt: SQLiteBlob;
  readonly response: SQLiteBlob;
}

export interface RecoverySuccessorCleanupProofRow {
  readonly predecessor_execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly provider_turn_uid: string;
  readonly native_absence_receipt_sha256: SQLiteBlob;
  readonly provider_terminal_receipt_sha256: SQLiteBlob;
  readonly provider_turn_binding_sha256: SQLiteBlob;
  readonly harness_ref: string;
  readonly provider_ref: string;
  readonly provider_session_ref: string;
  readonly provider_turn_ref: string;
  readonly terminal_source: AgentTurnProviderTerminalSource;
  readonly terminal_outcome: AgentTurnProviderTerminalOutcome;
  readonly session_disposition: AgentTurnProviderSessionDisposition;
  readonly assembled_at: SQLiteBlob;
  readonly idempotency_key: string;
  readonly proof_sha256: SQLiteBlob;
  readonly proof: SQLiteBlob;
}

export function requireText(value: string | null | undefined, name: string): string {
  if (value === null || value === undefined || value.length === 0) {
    throw new DurableLedgerInvariantError(`${name} is missing`);
  }
  return value;
}

export function validateMemoryEntry(entry: MemoryEntry): void {
  requireUID(entry.memoryEntryUid, "memory_entry_uid");
  requireUID(entry.spaceUid, "MemoryEntry.space_uid");
  requireUID(
    entry.createdByParticipantUid,
    "MemoryEntry.created_by_participant_uid",
  );
  if (
    entry.kind === MemoryEntryKind.UNSPECIFIED ||
    entry.createdAt === undefined ||
    entry.archivedAt !== undefined ||
    entry.supersededByMemoryEntryUid !== undefined ||
    entry.key === ""
  ) {
    throw new DurableLedgerInvariantError(
      "MemoryEntry create-time fields are invalid",
    );
  }
  timestampScalar(entry.createdAt, "MemoryEntry.created_at");
  if (entry.expiresAt !== undefined) {
    timestampScalar(entry.expiresAt, "MemoryEntry.expires_at");
    if (compareTimestamps(entry.expiresAt, entry.createdAt) <= 0) {
      throw new DurableLedgerInvariantError(
        "MemoryEntry.expires_at must be later than created_at",
      );
    }
  }
  if (entry.supersedesMemoryEntryUid !== undefined) {
    requireUID(
      entry.supersedesMemoryEntryUid,
      "MemoryEntry.supersedes_memory_entry_uid",
    );
  }
}

export function sameBeginPttRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  try {
    return equals(
      BeginPttRequestSchema,
      fromBinary(BeginPttRequestSchema, left),
      fromBinary(BeginPttRequestSchema, right),
    );
  } catch {
    throw new DurableLedgerInvariantError(
      "stored BeginPtt idempotency request is invalid",
    );
  }
}

export function sameCommitPttRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  try {
    return equals(
      CommitPttRequestSchema,
      fromBinary(CommitPttRequestSchema, left),
      fromBinary(CommitPttRequestSchema, right),
    );
  } catch {
    throw new DurableLedgerInvariantError(
      "stored CommitPtt idempotency request is invalid",
    );
  }
}

export function sameRegenerateTurnRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  let leftRequest: RegenerateTurnRequest;
  let rightRequest: RegenerateTurnRequest;
  try {
    leftRequest = fromBinary(RegenerateTurnRequestSchema, left);
    rightRequest = fromBinary(RegenerateTurnRequestSchema, right);
  } catch {
    throw new DurableLedgerInvariantError(
      "stored RegenerateTurn idempotency request is invalid",
    );
  }
  return equals(RegenerateTurnRequestSchema, leftRequest, rightRequest);
}

export function validateAnnotationInput(
  kind: AnnotationKind,
  reaction: string | undefined,
): void {
  if (kind === AnnotationKind.PIN) {
    if (reaction !== undefined) {
      throw new DurableLedgerInvariantError(
        "PIN annotation must not carry a reaction",
      );
    }
    return;
  }
  if (
    kind !== AnnotationKind.REACTION ||
    reaction === undefined ||
    reaction.length === 0 ||
    !validUnicodeScalars(reaction)
  ) {
    throw new DurableLedgerInvariantError(
      "REACTION annotation requires a non-empty Unicode-scalar key",
    );
  }
}

export function sameCreateThreadRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  let leftRequest: CreateThreadRequest;
  let rightRequest: CreateThreadRequest;
  try {
    leftRequest = fromBinary(CreateThreadRequestSchema, left);
    rightRequest = fromBinary(CreateThreadRequestSchema, right);
  } catch {
    throw new DurableLedgerInvariantError(
      "stored CreateThread idempotency request is invalid",
    );
  }
  return equals(CreateThreadRequestSchema, leftRequest, rightRequest);
}

export function validatePrincipalAuthorizationChangeInput(
  change: PrincipalAuthorizationChange,
): void {
  if (!Number.isSafeInteger(change.seq) || change.seq < 1) {
    throw new DurableLedgerInvariantError(
      "Principal authorization source sequence is invalid",
    );
  }
  requireTypedUID(change.hostUid, "host", "Principal authorization host_uid");
  requireTypedUID(
    change.principalUid,
    "pri",
    "Principal authorization principal_uid",
  );
  if (
    change.principal.principalUid !== change.principalUid ||
    change.principal.localOwner !== change.localOwner ||
    change.previousDigestSha256.byteLength !== 32 ||
    change.rowDigestSha256.byteLength !== 32 ||
    !Number.isFinite(change.committedAt.getTime()) ||
    change.committedAt.getTime() < 0
  ) {
    throw new DurableLedgerInvariantError(
      "Principal authorization source change is inconsistent",
    );
  }
  const principalDisabledAt = change.principal.disabledAt === undefined
    ? undefined
    : timestampDate(
      change.principal.disabledAt,
      "Principal authorization disabled_at",
    );
  if (
    (change.kind === "created" &&
      (change.disabledAt !== undefined || principalDisabledAt !== undefined)) ||
    (change.kind === "disabled" &&
      (
        change.localOwner ||
        change.disabledAt === undefined ||
        principalDisabledAt === undefined ||
        !Number.isFinite(change.disabledAt.getTime()) ||
        change.disabledAt.getTime() < 0 ||
        change.disabledAt.getTime() !== principalDisabledAt.getTime()
      )) ||
    (change.kind !== "created" && change.kind !== "disabled")
  ) {
    throw new DurableLedgerInvariantError(
      "Principal authorization source transition is invalid",
    );
  }
}

export function samePrincipalAuthorizationChange(
  left: PrincipalAuthorizationChange,
  right: PrincipalAuthorizationChange,
): boolean {
  return left.seq === right.seq &&
    left.hostUid === right.hostUid &&
    left.principalUid === right.principalUid &&
    equals(PrincipalSchema, left.principal, right.principal) &&
    left.localOwner === right.localOwner &&
    left.disabledAt?.getTime() === right.disabledAt?.getTime() &&
    left.kind === right.kind &&
    bytesEqual(left.previousDigestSha256, right.previousDigestSha256) &&
    bytesEqual(left.rowDigestSha256, right.rowDigestSha256) &&
    left.committedAt.getTime() === right.committedAt.getTime();
}

export function samePricingBasis(
  left: HostUsagePricingBasis | undefined,
  right: HostUsagePricingBasis | undefined,
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined &&
      bytesEqual(left.canonicalBytes, right.canonicalBytes) &&
      bytesEqual(left.sha256, right.sha256);
}

export function sameTimestampColumns(
  value: MessageShape<typeof TimestampSchema> | undefined,
  seconds: number | null,
  nanos: number | null,
): boolean {
  return value === undefined
    ? seconds === null && nanos === null
    : seconds !== null &&
      nanos !== null &&
      value.seconds === BigInt(seconds) &&
      value.nanos === nanos;
}

export interface Uint64DyadicBlock {
  readonly level: number;
  readonly start: bigint;
}

export function requireInterruptionReason(
  state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
  reasonRef: string,
): void {
  if (state !== ExecutionLeaseState.REVOKED && state !== ExecutionLeaseState.EXPIRED) {
    throw new DurableLedgerInvariantError("ExecutionLease interruption state is invalid");
  }
  const valid = state === ExecutionLeaseState.REVOKED
    ? INTERRUPTION_REVOKED_REASONS.has(reasonRef)
    : INTERRUPTION_EXPIRED_REASONS.has(reasonRef);
  if (!valid) {
    throw new DurableLedgerInvariantError("ExecutionLease interruption reason/state mismatch");
  }
}

export function requireExactRecoverySuccessor(
  predecessor: ExecutionLease,
  successor: ExecutionLease,
): void {
  requireRecoverySuccessorEpoch(predecessor, successor);
  const comparable = (lease: ExecutionLease) => {
    const value = clone(ExecutionLeaseSchema, lease);
    value.executionLeaseUid = "";
    value.nonce = new Uint8Array();
    value.issuedAt = undefined;
    value.expiresAt = undefined;
    value.hostSignature = new Uint8Array();
    value.predecessorExecutionLeaseUid = undefined;
    return canonicalProtoBytes(ExecutionLeaseSchema, value);
  };
  if (!bytesEqual(comparable(predecessor), comparable(successor))) {
    throw new DurableLedgerInvariantError(
      "recovery successor changed signed authority or subject",
    );
  }
}

export function requireNarrowedRecoverySuccessor(
  predecessor: ExecutionLease,
  successor: ExecutionLease,
): void {
  requireRecoverySuccessorEpoch(predecessor, successor);
  if (
    (predecessor.authority?.resources?.maximumTokenCount === undefined) !==
      (successor.authority?.resources?.maximumTokenCount === undefined) ||
    (predecessor.authority?.resources?.maximumCost === undefined) !==
      (successor.authority?.resources?.maximumCost === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "narrowed recovery successor changed usage cap presence",
    );
  }
  if (
    predecessor.authority?.resources?.maximumTokenCount ===
        successor.authority?.resources?.maximumTokenCount &&
    (
      predecessor.authority?.resources?.maximumCost === undefined
        ? successor.authority?.resources?.maximumCost === undefined
        : successor.authority?.resources?.maximumCost !== undefined &&
          equals(
            MonetaryAmountSchema,
            predecessor.authority.resources.maximumCost,
            successor.authority.resources.maximumCost,
          )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "narrowed recovery successor did not narrow usage authority",
    );
  }
  requireNoWiderUsageCaps(
    requireMessage(
      successor.authority?.resources,
      "recovery successor authority resources",
    ),
    create(UsageCapsSchema, {
      ...(predecessor.authority?.resources?.maximumTokenCount === undefined
        ? {}
        : {
          maximumTokenCount:
            predecessor.authority.resources.maximumTokenCount,
        }),
      ...(predecessor.authority?.resources?.maximumCost === undefined
        ? {}
        : {
          maximumCost: clone(
            MonetaryAmountSchema,
            predecessor.authority.resources.maximumCost,
          ),
        }),
    }),
    "recovery predecessor",
  );
  const comparable = (lease: ExecutionLease) => {
    const value = clone(ExecutionLeaseSchema, lease);
    value.executionLeaseUid = "";
    value.nonce = new Uint8Array();
    value.issuedAt = undefined;
    value.expiresAt = undefined;
    value.hostSignature = new Uint8Array();
    value.predecessorExecutionLeaseUid = undefined;
    value.authoritySha256 = new Uint8Array();
    const resources = requireMessage(
      value.authority?.resources,
      "recovery authority resources",
    );
    resources.maximumTokenCount = undefined;
    resources.maximumCost = undefined;
    return canonicalProtoBytes(ExecutionLeaseSchema, value);
  };
  if (!bytesEqual(comparable(predecessor), comparable(successor))) {
    throw new DurableLedgerInvariantError(
      "recovery successor changed signed authority or subject",
    );
  }
}

export function requireRecoverySuccessorEpoch(
  predecessor: ExecutionLease,
  successor: ExecutionLease,
): void {
  if (
    successor.predecessorExecutionLeaseUid !== predecessor.executionLeaseUid ||
    successor.executionLeaseUid === predecessor.executionLeaseUid ||
    bytesEqual(successor.nonce, predecessor.nonce)
  ) {
    throw new DurableLedgerInvariantError("recovery successor epoch identity is invalid");
  }
}

export function validateAgentSessionShape(session: AgentSession): void {
  requireUID(session.agentSessionUid, "agent_session_uid");
  requireUID(session.agentUid, "AgentSession.agent_uid");
  requireUID(session.participantUid, "AgentSession.participant_uid");
  requireUID(session.spaceUid, "AgentSession.space_uid");
  requireUID(session.threadUid, "AgentSession.thread_uid");
  requireUID(session.harnessRef, "AgentSession.harness_ref");
  requireUID(session.providerRef, "AgentSession.provider_ref");
  requireUID(session.modelRef, "AgentSession.model_ref");
  if (
    session.createdAt === undefined ||
    session.updatedAt === undefined ||
    (session.state !== AgentSessionState.STARTING &&
      session.state !== AgentSessionState.READY)
  ) {
    throw new DurableLedgerInvariantError("new AgentSession must be timestamped and ready to start");
  }
  if (
    (
      session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
      (session.providerStateRef === undefined || session.providerStateRef.length === 0)
    ) ||
    (
      session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT &&
      session.providerStateRef !== undefined
    )
  ) {
    throw new DurableLedgerInvariantError(
      "AgentSession provider persistence and state ref are inconsistent",
    );
  }
  if (
    session.harnessRef === "openai.codex-app-server" &&
    session.providerRef === "openai" &&
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT &&
    session.providerStateRef !== CODEX_PERSISTENT_PROVIDER_STATE_REF
  ) {
    throw new DurableLedgerInvariantError(
      "persistent Codex AgentSession requires the protected v1 provider profile",
    );
  }
}

export function validateThread(thread: Thread): void {
  requireUID(thread.threadUid, "thread_uid");
  requireUID(thread.spaceUid, "Thread.space_uid");
  requireUID(
    thread.createdByParticipantUid,
    "Thread.created_by_participant_uid",
  );
  if (
    thread.title.trim().length === 0 ||
    ![
      ThreadStatus.ACTIVE,
      ThreadStatus.RESOLVED,
      ThreadStatus.ARCHIVED,
    ].includes(thread.status) ||
    thread.createdAt === undefined ||
    thread.updatedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Thread requires a title, legal status, created_at, and updated_at",
    );
  }
}

export function validateParticipant(participant: Participant): void {
  requireUID(participant.participantUid, "participant_uid");
  if (
    participant.kind === ParticipantKind.UNSPECIFIED ||
    participant.displayName.length === 0 ||
    participant.createdAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Participant requires kind, display_name, and created_at",
    );
  }
  const hosted = participant.kind === ParticipantKind.HOSTED_AGENT;
  if (hosted !== (participant.agentUid !== undefined)) {
    throw new DurableLedgerInvariantError(
      "Participant.agent_uid must be present exactly for hosted agents",
    );
  }
  if (participant.agentUid !== undefined && participant.agentUid.length === 0) {
    throw new DurableLedgerInvariantError("Participant.agent_uid must not be empty");
  }
  if (hosted) {
    requireUID(
      participant.principalUid ?? "",
      "hosted Participant.principal_uid",
    );
  }
}

export function requireUID(value: string, label: string): void {
  if (value.length === 0) {
    throw new DurableLedgerInvariantError(`${label} must not be empty`);
  }
}

export function accountingCapSiblingSuspensionDigest(input: {
  readonly executionLeaseUid: string;
  readonly triggerExecutionLeaseUid: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerTurnUid: string;
  readonly triggerRevisionCount: number;
  readonly triggerResponseSha256: Uint8Array;
  readonly dispatchUid: string;
  readonly priorLeaseState:
    | ExecutionLeaseState.ISSUED
    | ExecutionLeaseState.CONSUMED;
  readonly workerGeneration?: bigint;
  readonly interruptionSha256?: Uint8Array;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.accounting-cap-sibling-suspension.v1"),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    UTF8_ENCODER.encode(input.triggerExecutionLeaseUid),
    UTF8_ENCODER.encode(input.triggerIdempotencyKey),
    UTF8_ENCODER.encode(input.triggerTurnUid),
    encodeSequence(BigInt(input.triggerRevisionCount)),
    input.triggerResponseSha256,
    UTF8_ENCODER.encode(input.dispatchUid),
    encodeSequence(BigInt(input.priorLeaseState)),
    input.workerGeneration === undefined
      ? new Uint8Array()
      : encodeSequence(input.workerGeneration),
    input.interruptionSha256 ?? new Uint8Array(),
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

export function accountingCapSiblingSuspensionSetDigest(input: {
  readonly triggerExecutionLeaseUid: string;
  readonly triggerIdempotencyKey: string;
  readonly triggerResponseSha256: Uint8Array;
  readonly suspensionDigests: readonly Uint8Array[];
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.accounting-cap-sibling-suspension-set.v1"),
    UTF8_ENCODER.encode(input.triggerExecutionLeaseUid),
    UTF8_ENCODER.encode(input.triggerIdempotencyKey),
    input.triggerResponseSha256,
    encodeSequence(BigInt(input.suspensionDigests.length)),
    ...input.suspensionDigests,
  ]);
}

export function accountingCapSiblingSuspensionFinalizationDigest(input: {
  readonly executionLeaseUid: string;
  readonly cleanupDisposition: ExecutionInterruptionCleanupDisposition;
  readonly requestSha256: Uint8Array;
  readonly responseSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly interruptionSha256: Uint8Array;
  readonly finalizedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode(
      "spaces.accounting-cap-sibling-suspension-finalization.v1",
    ),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    encodeSequence(BigInt(input.cleanupDisposition)),
    input.requestSha256,
    input.responseSha256,
    encodeSequence(input.workerGeneration),
    input.interruptionSha256,
    canonicalProtoBytes(TimestampSchema, input.finalizedAt),
  ]);
}

export function requireTypedUID(
  value: string,
  prefix: string,
  label: string,
): void {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  if (
    match === null ||
    match[1]![12] !== "7" ||
    !["8", "9", "a", "b"].includes(match[1]![16]!)
  ) {
    throw new DurableLedgerInvariantError(
      `${label} must be a typed UUIDv7`,
    );
  }
}

export function requireMessage<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new DurableLedgerInvariantError(`${label} must be set`);
  }
  return value;
}
