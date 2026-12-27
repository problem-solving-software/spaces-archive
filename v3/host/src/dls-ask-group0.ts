/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskExpirySchema,
  AskOptionSchema,
  AskExpiryBehavior,
  AskCancellationSchema,
  AskResolutionSchema,
  AskSchema,
  AskState,
  ExtensionDetailSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  RaiseAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER,
  AGENT_TURN_ASK_SOURCE_TIMEOUT,
  AskStorageLimits,
  DurableAgentTurnAskResolutionSource,
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  MAXIMUM_ASK_PAGE_SIZE,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  bytesEqual,
  compareTimestamps,
  digestLengthFramed,
  encodeSequence,
  framedSha256,
  requireMessage,
  requireUID,
  sha256,
  timestampScalar,
  unicodeScalars,
} from "./durable-ledger-support-misc.ts";

export interface AgentTurnAskBindingRow {
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly agent_session_uid: string;
  readonly space_uid: string;
  readonly thread_uid: string;
  readonly dispatch_uid: string;
  readonly turn_uid: string;
  readonly asking_participant_uid: string;
  readonly acknowledged_progress_seq: SQLiteBlob;
  readonly request_idempotency_key: string;
  readonly request_sha256: SQLiteBlob;
  readonly request: SQLiteBlob;
  readonly materialized_context_sha256: SQLiteBlob;
  readonly raised_space_ledger_seq: SQLiteBlob;
  readonly raised_envelope_sha256: SQLiteBlob;
  readonly runtime_binding_sha256: SQLiteBlob;
  readonly raised_at: SQLiteBlob;
}

export interface ActiveAgentTurnAskRow {
  readonly agent_session_uid: string;
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly space_uid: string;
  readonly thread_uid: string;
  readonly turn_uid: string;
}

export interface AgentTurnAskPreparedResolutionRow {
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly state: number;
  readonly envelope_participant_uid: string | null;
  readonly resolution_sha256: SQLiteBlob;
  readonly resolution: SQLiteBlob;
  readonly committed_mode: number;
  readonly candidate_sha256: SQLiteBlob;
  readonly delivery_sha256: SQLiteBlob;
  readonly prepared_sha256: SQLiteBlob;
  readonly prepared: SQLiteBlob;
  readonly response_sha256: SQLiteBlob;
  readonly response: SQLiteBlob;
  readonly prepared_at: SQLiteBlob;
}

export interface AgentTurnAskResolutionSourceIdentityRow {
  readonly source_kind: number;
  readonly source_session_uid: string | null;
  readonly source_principal_uid: string | null;
  readonly source_participant_uid: string | null;
  readonly source_client_uid: string | null;
  readonly source_method: string | null;
  readonly source_idempotency_key: string | null;
  readonly source_request_sha256: SQLiteBlob | null;
  readonly source_request: SQLiteBlob | null;
  readonly expiry_schedule_sha256: SQLiteBlob | null;
  readonly candidate_sha256: SQLiteBlob;
}

export interface AgentTurnAskResolutionSourceRow
  extends AgentTurnAskResolutionSourceIdentityRow {
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly runtime_binding_sha256: SQLiteBlob;
  readonly source_at: SQLiteBlob;
  readonly source_sha256: SQLiteBlob;
}

export interface AgentTurnAskResolutionReceiptRow {
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly request_idempotency_key: string;
  readonly delivery_sha256: SQLiteBlob;
  readonly request_sha256: SQLiteBlob;
  readonly request: SQLiteBlob;
  readonly response_sha256: SQLiteBlob;
  readonly response: SQLiteBlob;
  readonly space_uid: string;
  readonly resolved_space_ledger_seq: SQLiteBlob;
  readonly resolved_envelope_sha256: SQLiteBlob;
  readonly acknowledged_at: SQLiteBlob;
  readonly receipt_sha256: SQLiteBlob;
}

export interface AgentTurnAskSessionLossReceiptRow {
  readonly ask_uid: string;
  readonly execution_lease_uid: string;
  readonly worker_generation: SQLiteBlob;
  readonly runtime_binding_sha256: SQLiteBlob;
  readonly native_proof: SQLiteBlob;
  readonly native_proof_sha256: SQLiteBlob;
  readonly error_sha256: SQLiteBlob;
  readonly idempotency_key: string;
  readonly disposition: number;
  readonly space_uid: string;
  readonly resolved_space_ledger_seq: SQLiteBlob;
  readonly resolved_envelope_sha256: SQLiteBlob;
  readonly observed_at: SQLiteBlob;
  readonly recorded_at: SQLiteBlob;
  readonly agent_session: SQLiteBlob;
  readonly turn: SQLiteBlob;
  readonly lease_state: number;
  readonly attention_sequence: SQLiteBlob;
  readonly receipt_sha256: SQLiteBlob;
}

export function pendingAskInventoryWitness(
  orderedAskUids: readonly string[],
): { readonly count: number; readonly sha256: Uint8Array } {
  return {
    count: orderedAskUids.length,
    sha256: framedSha256(
      "spaces.pending-ask-inventory/1",
      orderedAskUids.map((askUid) => Buffer.from(askUid, "utf8")),
    ),
  };
}

export function agentTurnAskRuntimeBindingSha256(input: {
  readonly ask: Ask;
  readonly executionLeaseUid: string;
  readonly agentSessionUid: string;
  readonly workerGeneration: bigint;
  readonly acknowledgedProgressSeq: bigint;
  readonly requestSha256: Uint8Array;
  readonly materializedContextSha256: Uint8Array;
  readonly raisedEnvelopeSha256: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:agent-turn-ask-runtime-binding:v1", [
    text.encode(input.ask.askUid),
    text.encode(input.ask.spaceUid),
    text.encode(input.ask.threadUid),
    text.encode(input.ask.dispatchUid ?? ""),
    text.encode(input.ask.turnUid ?? ""),
    text.encode(input.ask.askingParticipantUid),
    text.encode(input.executionLeaseUid),
    text.encode(input.agentSessionUid),
    encodeSequence(input.workerGeneration),
    encodeSequence(input.acknowledgedProgressSeq),
    encodeSequence(input.ask.raisedSeq),
    input.requestSha256,
    input.materializedContextSha256,
    input.raisedEnvelopeSha256,
    sha256(canonicalProtoBytes(AskSchema, input.ask)),
  ]);
}

export function normalizedAgentTurnAskResolutionOutcome(
  state: AskState,
  outcome: NonNullable<Ask["resolution"]>["outcome"],
): NonNullable<Ask["resolution"]>["outcome"] {
  switch (outcome.case) {
    case "answer": {
      if (state !== AskState.ANSWERED) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask answer candidate state is invalid",
        );
      }
      const answer = clone(AskAnswerSchema, outcome.value);
      answer.committedMode = AnswerCommitMode.IN_PLACE;
      return { case: "answer", value: answer };
    }
    case "expiry":
      if (state !== AskState.EXPIRED) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask expiry candidate state is invalid",
        );
      }
      return {
        case: "expiry",
        value: clone(AskExpirySchema, outcome.value),
      };
    case "cancellation":
      if (state !== AskState.CANCELLED) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask cancellation candidate state is invalid",
        );
      }
      return {
        case: "cancellation",
        value: clone(AskCancellationSchema, outcome.value),
      };
    case undefined:
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask resolution candidate has no outcome",
      );
  }
}

export function validateAgentTurnAskResolutionAttribution(
  ask: Ask,
  state: AskState,
  resolution: NonNullable<Ask["resolution"]>,
  envelopeParticipantUid: string | undefined,
  repository: DurableSpaceLedgerRepository,
): void {
  if (state === AskState.ANSWERED) {
    if (
      resolution.outcome.case !== "answer" ||
      envelopeParticipantUid === undefined ||
      resolution.outcome.value.answeringParticipantUid !==
        envelopeParticipantUid
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask answer attribution is invalid",
      );
    }
    const participant = repository.participantInSpace(
      ask.spaceUid,
      envelopeParticipantUid,
    );
    if (
      participant?.kind !== ParticipantKind.HUMAN ||
      participant.deactivatedAt !== undefined ||
      envelopeParticipantUid === ask.askingParticipantUid
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask answerer must be an admitted human other than the asker",
      );
    }
    return;
  }
  if (envelopeParticipantUid !== undefined) {
    throw new DurableLedgerInvariantError(
      "system Agent-Turn Ask resolution must not claim a participant",
    );
  }
}

export function validateAgentTurnAskResolutionSource(
  ask: Ask,
  resolution: NonNullable<Ask["resolution"]>,
  candidateSha256: Uint8Array,
  source: DurableAgentTurnAskResolutionSource | undefined,
  repository: DurableSpaceLedgerRepository,
): void {
  if (source === undefined) return;
  if (candidateSha256.byteLength !== 32) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask source candidate digest is invalid",
    );
  }
  if (source.case === "timeout") {
    if (
      source.expiryScheduleSha256.byteLength !== 32 ||
      !bytesEqual(source.expiryScheduleSha256, askExpiryScheduleDigest(ask)) ||
      resolution.outcome.case !== "expiry"
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask timeout source is invalid",
      );
    }
    return;
  }
  const answer = resolution.outcome.case === "answer"
    ? resolution.outcome.value
    : undefined;
  const participant = repository.participantInSpace(
    ask.spaceUid,
    source.actor.participantUid,
  );
  if (
    source.request.askUid !== ask.askUid ||
    source.request.detail.case !== undefined ||
    source.request.idempotencyKey.length === 0 ||
    answer === undefined ||
    answer.selectedOptionKey !== source.request.selectedOptionKey ||
    answer.text !== source.request.text ||
    answer.answeringParticipantUid !== source.actor.participantUid ||
    answer.answeringClientUid !== source.actor.clientUid ||
    answer.committedMode !== AnswerCommitMode.IN_PLACE ||
    participant?.kind !== ParticipantKind.HUMAN ||
    participant.deactivatedAt !== undefined ||
    participant.principalUid !== source.actor.principalUid ||
    participant.participantUid === ask.askingParticipantUid
  ) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask public answer source is invalid",
    );
  }
}

export function agentTurnAskResolutionSourceMatches(
  row: AgentTurnAskResolutionSourceIdentityRow | null,
  source: DurableAgentTurnAskResolutionSource,
  candidateSha256: Uint8Array,
): boolean {
  if (row === null) return false;
  if (source.case === "timeout") {
    return bytesEqual(row.candidate_sha256, candidateSha256) &&
      row.source_kind === AGENT_TURN_ASK_SOURCE_TIMEOUT &&
      row.source_session_uid === null &&
      row.source_principal_uid === null &&
      row.source_participant_uid === null &&
      row.source_client_uid === null &&
      row.source_method === null &&
      row.source_idempotency_key === null &&
      row.source_request_sha256 === null &&
      row.source_request === null &&
      row.expiry_schedule_sha256 !== null &&
      bytesEqual(
        row.expiry_schedule_sha256,
        source.expiryScheduleSha256,
      );
  }
  const requestBytes = canonicalProtoBytes(
    AnswerAskRequestSchema,
    source.request,
  );
  return row.source_kind === AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER &&
    row.source_principal_uid === source.actor.principalUid &&
    row.source_method === AnswerAskRequestSchema.typeName &&
    row.source_idempotency_key === source.request.idempotencyKey &&
    row.source_request_sha256 !== null &&
    bytesEqual(row.source_request_sha256, sha256(requestBytes)) &&
    row.source_request !== null &&
    bytesEqual(row.source_request, requestBytes) &&
    row.expiry_schedule_sha256 === null;
}

export function validatePreparedAgentTurnAskExpiry(
  ask: Ask,
  resolution: NonNullable<Ask["resolution"]>,
  preparedAt: MessageShape<typeof TimestampSchema>,
): void {
  if (resolution.outcome.case !== "expiry") {
    if (
      ask.expiresAt !== undefined &&
      compareTimestamps(preparedAt, ask.expiresAt) >= 0
    ) {
      throw new DurableLedgerInvariantError(
        "due Agent-Turn Ask requires timeout expiry",
      );
    }
    return;
  }
  if (
    resolution.outcome.value.reason !== "timeout" ||
    ask.expiresAt === undefined ||
    compareTimestamps(preparedAt, ask.expiresAt) < 0
  ) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask timeout resolution is not due",
    );
  }
  const appliedDefault = resolution.outcome.value.appliedDefaultOptionKey;
  if (
    ask.expiryBehavior === AskExpiryBehavior.RESOLVE_DEFAULT
      ? appliedDefault === undefined ||
        appliedDefault !== ask.defaultOptionKey
      : ask.expiryBehavior !== AskExpiryBehavior.FAIL ||
        appliedDefault !== undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask timeout resolution default is invalid",
    );
  }
}

export function agentTurnAskResolutionCandidateSha256(input: {
  readonly askUid: string;
  readonly state: AskState;
  readonly outcome: NonNullable<Ask["resolution"]>["outcome"];
  readonly envelopeParticipantUid?: string;
  readonly requestSha256: Uint8Array;
  readonly runtimeBindingSha256: Uint8Array;
}): Uint8Array {
  const text = new TextEncoder();
  const resolution = create(AskResolutionSchema, {
    outcome: input.outcome,
  });
  return framedSha256("spaceskit:agent-turn-ask-resolution-candidate:v1", [
    text.encode(input.askUid),
    encodeSequence(BigInt(input.state)),
    text.encode(input.envelopeParticipantUid ?? ""),
    sha256(canonicalProtoBytes(AskResolutionSchema, resolution)),
    input.requestSha256,
    input.runtimeBindingSha256,
  ]);
}

export function agentTurnAskResolutionSourceSha256(input: {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly runtimeBindingSha256: Uint8Array;
  readonly sourceKind: number;
  readonly sessionUid?: string;
  readonly principalUid?: string;
  readonly participantUid?: string;
  readonly clientUid?: string;
  readonly method?: string;
  readonly idempotencyKey?: string;
  readonly requestSha256?: Uint8Array;
  readonly expiryScheduleSha256?: Uint8Array;
  readonly candidateSha256: Uint8Array;
  readonly sourceAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:agent-turn-ask-resolution-source:v1", [
    text.encode(input.askUid),
    text.encode(input.executionLeaseUid),
    encodeSequence(input.workerGeneration),
    input.runtimeBindingSha256,
    encodeSequence(BigInt(input.sourceKind)),
    text.encode(input.sessionUid ?? ""),
    text.encode(input.principalUid ?? ""),
    text.encode(input.participantUid ?? ""),
    text.encode(input.clientUid ?? ""),
    text.encode(input.method ?? ""),
    text.encode(input.idempotencyKey ?? ""),
    input.requestSha256 ?? new Uint8Array(),
    input.expiryScheduleSha256 ?? new Uint8Array(),
    input.candidateSha256,
    canonicalProtoBytes(TimestampSchema, input.sourceAt),
  ]);
}

export function agentTurnAskResolutionDeliverySha256(input: {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly state: AskState;
  readonly resolution: NonNullable<Ask["resolution"]>;
  readonly committedMode: AnswerCommitMode;
  readonly requestSha256: Uint8Array;
  readonly runtimeBindingSha256: Uint8Array;
  readonly candidateSha256: Uint8Array;
  readonly preparedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:agent-turn-ask-prepared-resolution:v1", [
    text.encode(input.askUid),
    text.encode(input.executionLeaseUid),
    encodeSequence(input.workerGeneration),
    encodeSequence(BigInt(input.state)),
    sha256(canonicalProtoBytes(AskResolutionSchema, input.resolution)),
    encodeSequence(BigInt(input.committedMode)),
    input.requestSha256,
    input.runtimeBindingSha256,
    input.candidateSha256,
    canonicalProtoBytes(TimestampSchema, input.preparedAt),
  ]);
}

export function agentTurnAskResolutionReceiptSha256(input: {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly deliverySha256: Uint8Array;
  readonly requestSha256: Uint8Array;
  readonly responseSha256: Uint8Array;
  readonly resolvedSpaceLedgerSeq: bigint;
  readonly resolvedEnvelopeSha256: Uint8Array;
  readonly acknowledgedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:agent-turn-ask-resolution-receipt:v1", [
    text.encode(input.askUid),
    text.encode(input.executionLeaseUid),
    encodeSequence(input.workerGeneration),
    input.deliverySha256,
    input.requestSha256,
    input.responseSha256,
    encodeSequence(input.resolvedSpaceLedgerSeq),
    input.resolvedEnvelopeSha256,
    canonicalProtoBytes(TimestampSchema, input.acknowledgedAt),
  ]);
}

export function agentTurnAskSessionLossReceiptSha256(input: {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly runtimeBindingSha256: Uint8Array;
  readonly nativeProofSha256: Uint8Array;
  readonly errorSha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly disposition: number;
  readonly spaceUid: string;
  readonly resolvedSpaceLedgerSeq: bigint;
  readonly resolvedEnvelopeSha256: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly recordedAt: MessageShape<typeof TimestampSchema>;
  readonly agentSessionSha256: Uint8Array;
  readonly turnSha256: Uint8Array;
  readonly leaseState: ExecutionLeaseState;
  readonly attentionSequence: bigint;
}): Uint8Array {
  const text = new TextEncoder();
  return framedSha256("spaceskit:agent-turn-ask-session-loss-receipt:v1", [
    text.encode(input.askUid),
    text.encode(input.executionLeaseUid),
    encodeSequence(input.workerGeneration),
    input.runtimeBindingSha256,
    input.nativeProofSha256,
    input.errorSha256,
    text.encode(input.idempotencyKey),
    encodeSequence(BigInt(input.disposition)),
    text.encode(input.spaceUid),
    encodeSequence(input.resolvedSpaceLedgerSeq),
    input.resolvedEnvelopeSha256,
    canonicalProtoBytes(TimestampSchema, input.observedAt),
    canonicalProtoBytes(TimestampSchema, input.recordedAt),
    input.agentSessionSha256,
    input.turnSha256,
    encodeSequence(BigInt(input.leaseState)),
    encodeSequence(input.attentionSequence),
  ]);
}

export function validateAskBounds(ask: Ask): void {
  requireUID(ask.askUid, "ask_uid");
  requireUID(ask.threadUid, "Ask.thread_uid");
  if (
    ask.state !== AskState.PENDING ||
    ask.resolution !== undefined ||
    unicodeScalars(ask.prompt) === 0 ||
    unicodeScalars(ask.prompt) > 200 ||
    new TextEncoder().encode(ask.body).byteLength > 16 * 1024 ||
    ask.options.length > 12
  ) {
    throw new DurableLedgerInvariantError("Ask raise-time fields are invalid");
  }
  if (ask.timeoutMs !== undefined && ask.timeoutMs === 0n) {
    throw new DurableLedgerInvariantError("Ask.timeout_ms must be absent or positive");
  }
  if (
    (ask.timeoutMs === undefined) !== (ask.expiresAt === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "Ask.timeout_ms and expires_at must be present together",
    );
  }
  if (ask.expiresAt !== undefined) {
    timestampScalar(ask.expiresAt, "Ask.expires_at");
    if (
      ask.expiryBehavior !== AskExpiryBehavior.FAIL &&
      ask.expiryBehavior !== AskExpiryBehavior.RESOLVE_DEFAULT
    ) {
      throw new DurableLedgerInvariantError(
        "timed Ask requires a supported expiry behavior",
      );
    }
  }
  const keys = new Set<string>();
  for (const option of ask.options) {
    if (
      option.optionKey.length === 0 ||
      keys.has(option.optionKey) ||
      unicodeScalars(option.label) > 48 ||
      unicodeScalars(option.description) > 200
    ) {
      throw new DurableLedgerInvariantError("Ask option bounds are invalid");
    }
    keys.add(option.optionKey);
  }
  if (ask.options.length === 0 && !ask.allowsFreeText) {
    throw new DurableLedgerInvariantError(
      "Ask requires options or free-text input",
    );
  }
  if (
    ask.defaultOptionKey !== undefined &&
    !keys.has(ask.defaultOptionKey)
  ) {
    throw new DurableLedgerInvariantError(
      "Ask default_option_key must name an option",
    );
  }
  if (
    ask.expiryBehavior === AskExpiryBehavior.RESOLVE_DEFAULT &&
    (ask.timeoutMs === undefined || ask.defaultOptionKey === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "RESOLVE_DEFAULT Ask requires timeout and default option",
    );
  }
}

export function wireRaiseMatchesAsk(
  request: RaiseAskRequest,
  ask: Ask,
): boolean {
  return request.spaceUid === ask.spaceUid &&
    request.threadUid === ask.threadUid &&
    request.turnUid === ask.turnUid &&
    request.dispatchUid === ask.dispatchUid &&
    request.kind === ask.kind &&
    request.prompt === ask.prompt &&
    request.body === ask.body &&
    request.options.length === ask.options.length &&
    request.options.every((option, index) =>
      equals(AskOptionSchema, option, ask.options[index]!)
    ) &&
    request.allowsFreeText === ask.allowsFreeText &&
    request.defaultOptionKey === ask.defaultOptionKey &&
    request.timeoutMs === ask.timeoutMs &&
    request.expiryBehavior === ask.expiryBehavior &&
    request.commitMode === ask.commitMode &&
    (
      request.detail.case === undefined
        ? ask.detail.case === undefined
        : request.detail.case === "extension" &&
          ask.detail.case === "extension" &&
          equals(
            ExtensionDetailSchema,
            request.detail.value,
            ask.detail.value,
          )
    );
}

export function validateAskResolution(
  ask: Ask,
  state: AskState,
  resolution: Ask["resolution"],
): void {
  if (resolution === undefined || resolution.resolvedAt === undefined) {
    throw new DurableLedgerInvariantError(
      "terminal Ask requires a timestamped resolution",
    );
  }
  const expected = state === AskState.ANSWERED
    ? "answer"
    : state === AskState.EXPIRED
    ? "expiry"
    : state === AskState.CANCELLED
    ? "cancellation"
    : undefined;
  if (expected === undefined || resolution.outcome.case !== expected) {
    throw new DurableLedgerInvariantError(
      "Ask state does not match its resolution outcome",
    );
  }
  if (resolution.outcome.case === "answer") {
    const answer = resolution.outcome.value;
    if (
      answer.selectedOptionKey === undefined &&
      (answer.text === undefined || answer.text.length === 0)
    ) {
      throw new DurableLedgerInvariantError(
        "Ask answer requires an option or free text",
      );
    }
    if (
      answer.selectedOptionKey !== undefined &&
      !ask.options.some((option) =>
        option.optionKey === answer.selectedOptionKey
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Ask answer selected_option_key is invalid",
      );
    }
    if (answer.text !== undefined && !ask.allowsFreeText) {
      throw new DurableLedgerInvariantError(
        "Ask does not allow a free-text answer",
      );
    }
  }
}

export function askExpiryScheduleDigest(ask: Ask): Uint8Array {
  const expiresAt = requireMessage(ask.expiresAt, "timed Ask.expires_at");
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.ask-expiry-schedule.v36"),
    UTF8_ENCODER.encode(ask.askUid),
    UTF8_ENCODER.encode(ask.spaceUid),
    encodeSequence(ask.raisedSeq),
    canonicalProtoBytes(TimestampSchema, expiresAt),
    encodeSequence(BigInt(ask.expiryBehavior)),
    UTF8_ENCODER.encode(ask.defaultOptionKey ?? ""),
  ]);
}

export function validateAskStorageLimits(
  limits: AskStorageLimits,
): AskStorageLimits {
  const values = [
    limits.maxPendingAsksPerSpace,
    limits.maxPendingAsksHostWide,
    limits.maxAskPageSize,
  ];
  if (
    values.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
    limits.maxPendingAsksPerSpace > limits.maxPendingAsksHostWide ||
    limits.maxAskPageSize > MAXIMUM_ASK_PAGE_SIZE
  ) {
    throw new DurableLedgerInvariantError(
      "Ask storage limits are invalid",
    );
  }
  return Object.freeze({ ...limits });
}
