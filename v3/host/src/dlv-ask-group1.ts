/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  SpaceLedgerEvent,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AskResolutionSchema,
  AskSchema,
  AskState,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  AgentTurnAskSessionLossReceiptRow,
  agentTurnAskSessionLossReceiptSha256,
  askExpiryScheduleDigest,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireMessage,
  sha256,
  uint64DyadicCover,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE,
  DurableAgentTurnAskSessionLossResult,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function interruptionOwnsRetiredAgentTurnAsk(
  database: Database,
  executionLeaseUid: string,
  agentSessionUid: string,
  askUid: string | null,
  workerGeneration?: bigint,
  requestedAt?: MessageShape<typeof TimestampSchema>,
  cancellationReason?: string,
): boolean {
  if (askUid === null) return false;
  if (
    database.query(
      `SELECT 1 FROM active_agent_turn_asks
       WHERE execution_lease_uid = ?`,
    ).get(executionLeaseUid) !== null
  ) {
    return false;
  }
  const row = database.query(
    `SELECT binding.agent_session_uid, binding.worker_generation,
            asks.message
     FROM agent_turn_ask_bindings AS binding
     JOIN asks ON asks.ask_uid = binding.ask_uid
     WHERE binding.execution_lease_uid = ? AND binding.ask_uid = ?`,
  ).get(executionLeaseUid, askUid) as {
    agent_session_uid: string;
    worker_generation: SQLiteBlob;
    message: SQLiteBlob;
  } | null;
  if (row === null || row.agent_session_uid !== agentSessionUid) {
    return false;
  }
  const ask = decodeStoredCanonical(
    AskSchema,
    row.message,
    "stored interrupted Agent-Turn Ask is invalid",
  );
  return ask.state === AskState.CANCELLED &&
    ask.resolution?.outcome.case === "cancellation" &&
    (
      workerGeneration === undefined ||
      decodeSequence(row.worker_generation) === workerGeneration
    ) &&
    (
      requestedAt === undefined ||
      (
        ask.resolution.resolvedAt !== undefined &&
        equals(TimestampSchema, ask.resolution.resolvedAt, requestedAt)
      )
    ) &&
    (
      cancellationReason === undefined ||
      ask.resolution.outcome.value.reason === cancellationReason
    );
}

export function matchingRetiredAgentTurnAskUidForInterruption(
  database: Database,
  lease: ExecutionLease,
  workerGeneration: bigint,
  requestedAt: MessageShape<typeof TimestampSchema>,
  cancellationReason: string,
): string | null {
  const rows = database.query(
    `SELECT binding.ask_uid, binding.agent_session_uid,
            binding.worker_generation, asks.message
     FROM agent_turn_ask_bindings AS binding
     JOIN asks ON asks.ask_uid = binding.ask_uid
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.ask_uid`,
  ).all(lease.executionLeaseUid) as Array<{
    ask_uid: string;
    agent_session_uid: string;
    worker_generation: SQLiteBlob;
    message: SQLiteBlob;
  }>;
  const matches = rows.filter((row) => {
    if (
      row.agent_session_uid !== lease.agentSessionUid ||
      decodeSequence(row.worker_generation) !== workerGeneration
    ) {
      return false;
    }
    const ask = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored interrupted Agent-Turn Ask is invalid",
    );
    return ask.state === AskState.CANCELLED &&
      ask.resolution?.outcome.case === "cancellation" &&
      ask.resolution.outcome.value.reason === cancellationReason &&
      ask.resolution.resolvedAt !== undefined &&
      equals(TimestampSchema, ask.resolution.resolvedAt, requestedAt);
  });
  if (matches.length > 1) {
    throw new DurableLedgerInvariantError(
      "interruption has multiple matching retired Agent-Turn Asks",
    );
  }
  return matches[0]?.ask_uid ?? null;
}

export function insertAgentTurnAskSessionLossReceiptInsideTransaction(
  database: Database,
  input: {
  readonly askUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
  readonly error: ProtocolError;
  readonly idempotencyKey: string;
  readonly disposition: number;
  readonly envelope: EventEnvelope;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly recordedAt: MessageShape<typeof TimestampSchema>;
  readonly agentSession: AgentSession;
  readonly turn: Turn;
  readonly leaseState: ExecutionLeaseState;
  readonly attentionSequence: bigint;
}): DurableAgentTurnAskSessionLossResult {
  const binding = database.query(
    `SELECT runtime_binding_sha256
     FROM agent_turn_ask_bindings
     WHERE ask_uid = ? AND execution_lease_uid = ?
       AND worker_generation = ?`,
  ).get(
    input.askUid,
    input.executionLeaseUid,
    encodeSequence(input.workerGeneration),
  ) as { runtime_binding_sha256: SQLiteBlob } | null;
  if (binding === null) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask session-loss receipt lost its runtime binding",
    );
  }
  const ask = readRequired(database, 
    "asks",
    "ask_uid",
    input.askUid,
    AskSchema,
  );
  if (
    ask.state !== AskState.EXPIRED ||
    ask.resolution?.outcome.case !== "expiry" ||
    ask.resolution.outcome.value.reason !== "session_lost" ||
    ask.resolution.resolvedAt === undefined ||
    !equals(TimestampSchema, ask.resolution.resolvedAt, input.recordedAt)
  ) {
    throw new DurableLedgerInvariantError(
      "Agent-Turn Ask session-loss receipt has no terminal Ask",
    );
  }
  const envelopeSha256 = sha256(
    canonicalProtoBytes(EventEnvelopeSchema, input.envelope),
  );
  const nativeProofSha256 = sha256(input.nativeProof);
  const errorSha256 = sha256(canonicalProtoBytes(ErrorSchema, input.error));
  const agentSessionBytes = canonicalProtoBytes(
    AgentSessionSchema,
    input.agentSession,
  );
  const turnBytes = canonicalProtoBytes(TurnSchema, input.turn);
  const receiptSha256 = agentTurnAskSessionLossReceiptSha256({
    askUid: input.askUid,
    executionLeaseUid: input.executionLeaseUid,
    workerGeneration: input.workerGeneration,
    runtimeBindingSha256: binding.runtime_binding_sha256,
    nativeProofSha256,
    errorSha256,
    idempotencyKey: input.idempotencyKey,
    disposition: input.disposition,
    spaceUid: ask.spaceUid,
    resolvedSpaceLedgerSeq: input.envelope.seq,
    resolvedEnvelopeSha256: envelopeSha256,
    observedAt: input.observedAt,
    recordedAt: input.recordedAt,
    agentSessionSha256: sha256(agentSessionBytes),
    turnSha256: sha256(turnBytes),
    leaseState: input.leaseState,
    attentionSequence: input.attentionSequence,
  });
  database.query(
    `INSERT INTO agent_turn_ask_session_loss_receipts(
       ask_uid, execution_lease_uid, worker_generation,
       runtime_binding_sha256, native_proof, native_proof_sha256,
       error_sha256,
       idempotency_key, disposition, space_uid,
       resolved_space_ledger_seq, resolved_envelope_sha256,
       observed_at, recorded_at, agent_session, turn, lease_state,
       attention_sequence, receipt_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.askUid,
    input.executionLeaseUid,
    encodeSequence(input.workerGeneration),
    binding.runtime_binding_sha256,
    input.nativeProof,
    nativeProofSha256,
    errorSha256,
    input.idempotencyKey,
    input.disposition,
    ask.spaceUid,
    encodeSequence(input.envelope.seq),
    envelopeSha256,
    canonicalProtoBytes(TimestampSchema, input.observedAt),
    canonicalProtoBytes(TimestampSchema, input.recordedAt),
    agentSessionBytes,
    turnBytes,
    input.leaseState,
    encodeSequence(input.attentionSequence),
    receiptSha256,
  );
  return {
    ask,
    agentSession: clone(AgentSessionSchema, input.agentSession),
    turn: clone(TurnSchema, input.turn),
    leaseState: input.leaseState,
    disposition:
      input.disposition === AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE
        ? "resumable"
        : "nonresumable",
    committedSpaceLedgerSeq: input.envelope.seq,
    attentionSequence: input.attentionSequence,
    replayed: false,
  };
}

export function findAgentTurnAskSessionLossReceipt(
  database: Database,
  askUid: string,
): {
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly nativeProof: Uint8Array;
  readonly errorSha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly result: DurableAgentTurnAskSessionLossResult;
} | undefined {
  const row = database.query(
    `SELECT ask_uid, execution_lease_uid, worker_generation,
            runtime_binding_sha256, native_proof, native_proof_sha256,
            error_sha256,
            idempotency_key, disposition, space_uid,
            resolved_space_ledger_seq, resolved_envelope_sha256,
            observed_at, recorded_at, agent_session, turn, lease_state,
            attention_sequence, receipt_sha256
     FROM agent_turn_ask_session_loss_receipts WHERE ask_uid = ?`,
  ).get(askUid) as AgentTurnAskSessionLossReceiptRow | null;
  if (row === null) return undefined;
  const ask = readRequired(database, "asks", "ask_uid", askUid, AskSchema);
  const session = decodeStoredCanonical(
    AgentSessionSchema,
    row.agent_session,
    "stored Agent-Turn Ask session-loss session is invalid",
  );
  const turn = decodeStoredCanonical(
    TurnSchema,
    row.turn,
    "stored Agent-Turn Ask session-loss Turn is invalid",
  );
  return {
    executionLeaseUid: row.execution_lease_uid,
    workerGeneration: decodeSequence(row.worker_generation),
    nativeProof: Uint8Array.from(row.native_proof),
    errorSha256: Uint8Array.from(row.error_sha256),
    idempotencyKey: row.idempotency_key,
    result: {
      ask,
      agentSession: session,
      turn,
      leaseState: row.lease_state as ExecutionLeaseState,
      disposition:
        row.disposition === AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE
          ? "resumable"
          : "nonresumable",
      committedSpaceLedgerSeq:
        decodeSequence(row.resolved_space_ledger_seq),
      attentionSequence: decodeSequence(row.attention_sequence),
      replayed: true,
    },
  };
}

export function projectAskQueryVersionInsideTransaction(
  database: Database,
  spaceUid: string,
  event: SpaceLedgerEvent,
  sequence: bigint,
): void {
  if (event.event.case === "askRaised") {
    const ask = requireMessage(event.event.value.ask, "AskRaisedEvent.ask");
    database.query(
      `INSERT INTO ask_versions(
         space_uid, ask_uid, raised_seq, state,
         valid_from_seq, message
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      spaceUid,
      ask.askUid,
      encodeSequence(ask.raisedSeq),
      ask.state,
      encodeSequence(sequence),
      canonicalProtoBytes(AskSchema, ask),
    );
    return;
  }
  if (event.event.case !== "askResolved") return;
  const pending = database.query(
    `SELECT raised_seq, message
     FROM ask_versions
     WHERE space_uid = ? AND ask_uid = ? AND state = ?`,
  ).get(spaceUid, event.event.value.askUid, AskState.PENDING) as {
    raised_seq: SQLiteBlob;
    message: SQLiteBlob;
  } | null;
  if (pending === null) {
    throw new DurableLedgerInvariantError(
      "Ask query projection has no pending version",
    );
  }
  const ask = decodeStoredCanonical(
    AskSchema,
    pending.message,
    "stored pending Ask query version is invalid",
  );
  ask.state = event.event.value.state;
  ask.resolution = clone(
    AskResolutionSchema,
    requireMessage(
      event.event.value.resolution,
      "AskResolvedEvent.resolution",
    ),
  );
  database.query(
    `INSERT INTO ask_versions(
       space_uid, ask_uid, raised_seq, state,
       valid_from_seq, message
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    spaceUid,
    ask.askUid,
    pending.raised_seq,
    ask.state,
    encodeSequence(sequence),
    canonicalProtoBytes(AskSchema, ask),
  );
}

export function insertAskTemporalIntervalInsideTransaction(
  database: Database,
  spaceUid: string,
  askUid: string,
  state: AskState,
  raisedSequence: bigint,
  versionSourceSequence: bigint,
  intervalStart: bigint,
  intervalEndExclusive: bigint,
): void {
  const insert = database.query(
    `INSERT INTO ask_temporal_memberships(
       space_uid, state, node_level, node_start,
       raised_seq, ask_uid, version_valid_from_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (
    const block of uint64DyadicCover(intervalStart, intervalEndExclusive)
  ) {
    insert.run(
      spaceUid,
      state,
      block.level,
      encodeSequence(block.start),
      encodeSequence(raisedSequence),
      askUid,
      encodeSequence(versionSourceSequence),
    );
  }
}

export function recordAskExpiryScheduleInsideTransaction(
  database: Database,
  spaceUid: string,
  ledger: SpaceLedgerEvent,
  sequence: bigint,
): void {
  if (ledger.event.case === "askRaised") {
    const ask = requireMessage(
      ledger.event.value.ask,
      "AskRaisedEvent.ask",
    );
    if (ask.expiresAt === undefined) return;
    database.query(
      `INSERT INTO ask_expiry_schedule(
         ask_uid, space_uid, raised_seq, expires_seconds, expires_nanos,
         expiry_behavior, default_option_key, resolved_seq,
         schedule_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      ask.askUid,
      spaceUid,
      encodeSequence(sequence),
      Number(ask.expiresAt.seconds),
      ask.expiresAt.nanos,
      ask.expiryBehavior,
      ask.defaultOptionKey ?? null,
      askExpiryScheduleDigest(ask),
    );
    return;
  }
  if (ledger.event.case !== "askResolved") return;
  const ask = readRequired(database, 
    "asks",
    "ask_uid",
    ledger.event.value.askUid,
    AskSchema,
  );
  if (ask.expiresAt === undefined) return;
  const changed = database.query(
    `UPDATE ask_expiry_schedule SET resolved_seq = ?
     WHERE ask_uid = ? AND space_uid = ? AND resolved_seq IS NULL`,
  ).run(
    encodeSequence(sequence),
    ask.askUid,
    spaceUid,
  );
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "timed Ask lost its unresolved expiry schedule",
    );
  }
}
