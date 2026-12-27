import {
  Database,
} from "bun:sqlite";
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
import {
  createHash,
} from "node:crypto";
import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  RegenerateTurnResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  RegenerateTurnResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceCall,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  VoiceCallSchema,
  VoiceRouteCandidateSchema,
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  AnswerCommitMode,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderBinding,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  BindAgentTurnProviderRequestSchema,
  BindAgentTurnProviderResponseSchema,
  RequestAgentTurnAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveMemoryEntryResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import {
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
import {
  bytesEqual,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  projectMemory,
  requireTypedUID,
  requireUID,
  sameRegenerateTurnRequest,
  sha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireLiveSpace,
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  memoryLastSequenceInsideTransaction,
  currentMemoryEntryForKey,
  executionLeaseRow,
} from "./durable-space-ledger-validators.ts";
import {
  replayMemoryPage,
  listAsksAtInsideTransaction,
} from "./durable-ledger-ops.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
  DurableAgentTurnAskPreparedResolution,
  DurableAskPageQuery,
  DurableIdempotencyKey,
  DurableMemoryProjection,
  VoiceStorageLimits,
} from "./durable-space-ledger.ts";
import {
  DurableAgentTurnAskSessionLossCandidate,
  DurableWireAskOwner,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";
import {
  DurableAgentSessionAttentionSource,
  DurableStreamBoundary,
  DurableWireAskDeadline,
  VoiceRouteAnswerContext,
} from "./durable-space-ledger.ts";

export function ledgerVoiceStorageLimits(
  _database: Database,
  voiceStorageLimits: VoiceStorageLimits,
): VoiceStorageLimits {
    return { ...voiceStorageLimits };
  }

export function ledgerAskStorageLimits(
  _database: Database,
  askStorageLimits: AskStorageLimits,
): AskStorageLimits {
    return { ...askStorageLimits };
  }

export function ledgerVoiceRouteAskOwner(
  database: Database,
  askUid: string,
): boolean {
    requireTypedUID(askUid, "ask", "Voice route Ask ask_uid");
    return database.query(
      "SELECT 1 AS present FROM voice_route_asks WHERE ask_uid = ?").get(askUid) !== null;
  }

export function ledgerListPendingVoiceRouteAskDeadlines(
  database: Database,
): readonly DurableWireAskDeadline[] {
    const rows = database.query(
      `SELECT asks.message
       FROM voice_route_asks AS owner
       JOIN asks ON asks.ask_uid = owner.ask_uid
       ORDER BY owner.ask_uid`).all() as Array<{ message: SQLiteBlob }>;
    return rows.flatMap((row) => {
      const ask = decodeStoredCanonical(
        AskSchema,
        row.message,
        "stored Voice route Ask is invalid");
      return ask.state === AskState.PENDING && ask.expiresAt !== undefined
        ? [{
          askUid: ask.askUid,
          expiresAt: clone(TimestampSchema, ask.expiresAt),
        }]
        : [];
    });
  }

export function ledgerVoiceRouteAnswerContext(
  database: Database,
  askUid: string,
  optionKey: string,
): VoiceRouteAnswerContext | undefined {
    requireTypedUID(askUid, "ask", "Voice route Ask ask_uid");
    if (optionKey.length === 0) return undefined;
    const row = database.query(
      `SELECT owner.source_commit_request,
              owner.source_commit_request_sha256,
              owner.candidate_set_sha256,
              calls.message AS call_message,
              candidate.route, candidate.candidate_sha256,
              candidate.label, candidate.reason, candidate.ordinal
       FROM voice_route_asks AS owner
       JOIN voice_calls AS calls ON calls.call_uid = owner.call_uid
       JOIN voice_route_candidates AS candidate
         ON candidate.call_uid = owner.call_uid
        AND candidate.option_key = ?
       WHERE owner.ask_uid = ?`).get(optionKey, askUid) as {
      source_commit_request: SQLiteBlob;
      source_commit_request_sha256: SQLiteBlob;
      candidate_set_sha256: SQLiteBlob;
      call_message: SQLiteBlob;
      route: SQLiteBlob;
      candidate_sha256: SQLiteBlob;
      label: string;
      reason: string;
      ordinal: number;
    } | null;
    if (row === null) return undefined;
    if (!bytesEqual(
      sha256(row.source_commit_request),
      row.source_commit_request_sha256)) {
      throw new DurableLedgerInvariantError(
        "Voice route source Commit request digest is invalid");
    }
    const route = decodeStoredCanonical(
      VoiceRouteSchema,
      row.route,
      "stored Voice route candidate is invalid");
    if (!bytesEqual(
      voiceRouteCandidateDigest(route),
      row.candidate_sha256)) {
      throw new DurableLedgerInvariantError(
        "Voice route candidate digest is invalid");
    }
    const call = decodeStoredCanonical(
      VoiceCallSchema,
      row.call_message,
      "stored VoiceCall is invalid");
    const commitRequest = decodeStoredCanonical(
      CommitPttRequestSchema,
      row.source_commit_request,
      "stored Voice Commit request is invalid");
    return {
      call,
      commitRequest,
      candidate: create(VoiceRouteCandidateSchema, {
        optionKey,
        route,
        label: row.label,
        reason: row.reason,
        candidateSha256: new Uint8Array(row.candidate_sha256),
      }),
    };
  }

export function ledgerFindVoiceCall(
  database: Database,
  callUid: string,
): VoiceCall | undefined {
    requireUID(callUid, "call_uid");
    const row = database.query(
      "SELECT message FROM voice_calls WHERE call_uid = ?").get(callUid) as { message: SQLiteBlob } | null;
    return row === null ? undefined : fromBinary(VoiceCallSchema, row.message);
  }

export function ledgerFindVoiceCallByCaptureIdentity(
  database: Database,
  principalUid: string,
  originatingClientUid: string,
  captureIdempotencyKey: string,
): VoiceCall | undefined {
    requireUID(principalUid, "principal_uid");
    requireUID(originatingClientUid, "originating_client_uid");
    if (captureIdempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError(
        "capture_idempotency_key must not be empty");
    }
    const row = database.query(
      `SELECT message FROM voice_calls
       WHERE principal_uid = ? AND originating_client_uid = ?
         AND capture_idempotency_key = ?`).get(
      principalUid,
      originatingClientUid,
      captureIdempotencyKey) as { message: SQLiteBlob } | null;
    return row === null ? undefined : fromBinary(VoiceCallSchema, row.message);
  }

export function ledgerRegenerateTurnIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (!sameRegenerateTurnRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== RegenerateTurnResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored RegenerateTurn idempotency result type is invalid");
    }
    return fromBinary(RegenerateTurnResponseSchema, existing.result);
  }

export function ledgerStoredRegenerateTurnResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (existing.result_type !== RegenerateTurnResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored RegenerateTurn idempotency result type is invalid");
    }
    return fromBinary(RegenerateTurnResponseSchema, existing.result);
  }

export function ledgerWireAskOwner(
  database: Database,
  askUid: string,
): DurableWireAskOwner | undefined {
    const row = database.query(
      `SELECT owner_principal_uid, owner_participant_uid,
              accepted_session_uid, accepted_client_uid
       FROM wire_ask_owners WHERE ask_uid = ?`).get(askUid) as {
      owner_principal_uid: string;
      owner_participant_uid: string;
      accepted_session_uid: string;
      accepted_client_uid: string | null;
    } | null;
    if (row === null) return undefined;
    return {
      principalUid: row.owner_principal_uid,
      participantUid: row.owner_participant_uid,
      sessionUid: row.accepted_session_uid,
      ...(row.accepted_client_uid === null
        ? {}
        : { clientUid: row.accepted_client_uid }),
    };
  }

export function ledgerListPendingWireAskDeadlines(
  database: Database,
): readonly DurableWireAskDeadline[] {
    const rows = database.query(
      `SELECT asks.message
       FROM wire_ask_owners AS owner
       JOIN asks ON asks.ask_uid = owner.ask_uid
       ORDER BY owner.ask_uid`).all() as Array<{ message: SQLiteBlob }>;
    return rows.flatMap((row) => {
      const ask = decodeStoredCanonical(
        AskSchema,
        row.message,
        "stored wire Ask is invalid");
      return ask.state === AskState.PENDING && ask.expiresAt !== undefined
        ? [{
          askUid: ask.askUid,
          expiresAt: clone(TimestampSchema, ask.expiresAt),
        }]
        : [];
    });
  }

export function ledgerFindAgentTurnAskPreparedResolution(
  database: Database,
  askUid: string,
): DurableAgentTurnAskPreparedResolution | undefined {
    requireUID(askUid, "ask_uid");
    const stored = database.query(
      `SELECT response FROM agent_turn_ask_prepared_resolutions
       WHERE ask_uid = ?`).get(askUid) as { response: SQLiteBlob } | null;
    if (stored === null) return undefined;
    return {
      response: decodeStoredCanonical(
        RequestAgentTurnAskResponseSchema,
        stored.response,
        "stored Agent-Turn Ask prepared response is invalid"),
      replayed: true,
    };
  }

export function ledgerListPendingAgentTurnAskSessionLossCandidates(
  database: Database,
): DurableAgentTurnAskSessionLossCandidate[] {
    const rows = database.query(
      `SELECT active.ask_uid, active.execution_lease_uid,
              binding.worker_generation, binding.runtime_binding_sha256
       FROM active_agent_turn_asks AS active
       JOIN agent_turn_ask_bindings AS binding
         ON binding.ask_uid = active.ask_uid
       ORDER BY active.ask_uid`).all() as Array<{
      ask_uid: string;
      execution_lease_uid: string;
      worker_generation: SQLiteBlob;
      runtime_binding_sha256: SQLiteBlob;
    }>;
    return rows.map((row) => {
      const ask = readRequired(database, "asks", "ask_uid", row.ask_uid, AskSchema);
      if (
        ask.state !== AskState.PENDING ||
        ask.commitMode !== AnswerCommitMode.IN_PLACE
      ) {
        throw new DurableLedgerInvariantError(
          "active Agent-Turn Ask is not pending IN_PLACE recovery work");
      }
      return {
        askUid: row.ask_uid,
        executionLeaseUid: row.execution_lease_uid,
        workerGeneration: decodeSequence(row.worker_generation),
        runtimeBindingSha256: Uint8Array.from(row.runtime_binding_sha256),
      };
    });
  }

export function ledgerFindAgentTurnProviderBinding(
  database: Database,
  turnUid: string,
): AgentTurnProviderBinding | undefined {
    requireUID(turnUid, "turn_uid");
    const row = database.query(
      `SELECT agent_session_uid, execution_lease_uid, harness_ref, provider_ref,
              provider_session_ref, provider_turn_ref, provider_session_persistence,
              provider_state_ref, idempotency_key, request_sha256, request, response, bound_at
       FROM agent_turn_provider_bindings WHERE turn_uid = ?`).get(turnUid) as {
      agent_session_uid: string;
      execution_lease_uid: string;
      harness_ref: string;
      provider_ref: string;
      provider_session_ref: string;
      provider_turn_ref: string;
      provider_session_persistence: number;
      provider_state_ref: string | null;
      idempotency_key: string;
      request_sha256: SQLiteBlob;
      request: SQLiteBlob;
      response: SQLiteBlob;
      bound_at: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    const request = decodeStoredCanonical(
      BindAgentTurnProviderRequestSchema,
      row.request,
      "stored Agent Turn provider binding request is invalid");
    const response = decodeStoredCanonical(
      BindAgentTurnProviderResponseSchema,
      row.response,
      "stored Agent Turn provider binding response is invalid");
    const boundAt = decodeStoredCanonical(
      TimestampSchema,
      row.bound_at,
      "stored Agent Turn provider binding timestamp is invalid");
    const binding = response.binding;
    const session = readRequired(database, 
      "agent_sessions",
      "agent_session_uid",
      row.agent_session_uid,
      AgentSessionSchema);
    const establishingLease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      executionLeaseRow(database, row.execution_lease_uid).message,
      "stored Agent Turn provider binding lease is invalid");
    if (
      binding === undefined ||
      binding.boundAt === undefined ||
      binding.turnUid !== turnUid ||
      binding.agentSessionUid !== row.agent_session_uid ||
      binding.providerSessionRef !== row.provider_session_ref ||
      binding.providerTurnRef !== row.provider_turn_ref ||
      binding.providerSessionPersistence !== row.provider_session_persistence ||
      binding.providerStateRef !== (row.provider_state_ref ?? undefined) ||
      binding.establishingExecutionLeaseUid !== row.execution_lease_uid ||
      !equals(TimestampSchema, binding.boundAt, boundAt) ||
      request.executionLeaseUid !== row.execution_lease_uid ||
      request.providerTurnRef !== row.provider_turn_ref ||
      request.idempotencyKey !== row.idempotency_key ||
      !bytesEqual(
        row.request_sha256,
        createHash("sha256").update(row.request).digest()) ||
      session.harnessRef !== row.harness_ref ||
      session.providerRef !== row.provider_ref ||
      session.providerSessionRef !== row.provider_session_ref ||
      session.providerSessionPersistence !== row.provider_session_persistence ||
      session.providerStateRef !== (row.provider_state_ref ?? undefined) ||
      establishingLease.turnUid !== turnUid ||
      establishingLease.agentSessionUid !== row.agent_session_uid
    ) {
      throw new DurableLedgerInvariantError("stored Agent Turn provider binding is inconsistent");
    }
    return binding;
  }

export function ledgerListAgentSessionAttentionSources(
  database: Database,
  spaceUid: string,
): readonly DurableAgentSessionAttentionSource[] {
    requireLiveSpace(database, spaceUid);
    const rows = database.query(
      `SELECT session.agent_session_uid, session.message,
              attention.state, attention.state_changed_at,
              active.turn_uid, active.dispatch_uid,
              active_ask.ask_uid
       FROM agent_sessions AS session
       JOIN agent_session_attention_states AS attention
         ON attention.agent_session_uid = session.agent_session_uid
       LEFT JOIN (
         SELECT execution.agent_session_uid, lease.turn_uid,
                lease.dispatch_uid, lease.execution_lease_uid
         FROM agent_turn_executions AS execution
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid =
             execution.current_execution_lease_uid
         WHERE lease.state = ?
            OR (
              lease.state IN (?, ?) AND EXISTS (
                SELECT 1 FROM execution_lease_interruptions AS interruption
                LEFT JOIN execution_lease_interruption_finalizations
                  AS finalization
                  ON finalization.execution_lease_uid =
                    interruption.execution_lease_uid
                WHERE interruption.execution_lease_uid =
                    lease.execution_lease_uid
                  AND finalization.execution_lease_uid IS NULL
              )
            )
       ) AS active
         ON active.agent_session_uid = session.agent_session_uid
       LEFT JOIN active_agent_turn_asks AS active_ask
         ON active_ask.agent_session_uid = session.agent_session_uid
        AND active_ask.execution_lease_uid =
          active.execution_lease_uid
       WHERE session.space_uid = ?
       ORDER BY session.agent_session_uid`).all(
      ExecutionLeaseState.CONSUMED,
      ExecutionLeaseState.REVOKED,
      ExecutionLeaseState.EXPIRED,
      spaceUid) as Array<{
      agent_session_uid: string;
      message: SQLiteBlob;
      state: number;
      state_changed_at: SQLiteBlob;
      turn_uid: string | null;
      dispatch_uid: string | null;
      ask_uid: string | null;
    }>;
    const seen = new Set<string>();
    return rows.map((row) => {
      if (seen.has(row.agent_session_uid)) {
        throw new DurableLedgerInvariantError(
          "AgentSession has multiple active Attention executions");
      }
      seen.add(row.agent_session_uid);
      const agentSession = decodeStoredCanonical(
        AgentSessionSchema,
        row.message,
        "stored AgentSession Attention source is invalid");
      const stateChangedAt = decodeStoredCanonical(
        TimestampSchema,
        row.state_changed_at,
        "stored AgentSession Attention transition time is invalid");
      if (
        agentSession.agentSessionUid !== row.agent_session_uid ||
        agentSession.spaceUid !== spaceUid ||
        agentSession.state !== row.state ||
        (
          agentSession.state === AgentSessionState.WAITING_ASK
            ? row.ask_uid === null || row.turn_uid === null ||
              row.dispatch_uid === null
            : row.ask_uid !== null
        ) ||
        (
          agentSession.state === AgentSessionState.RUNNING ||
            agentSession.state === AgentSessionState.WAITING_ASK ||
            agentSession.state === AgentSessionState.INTERRUPTING
            ? row.turn_uid === null || row.dispatch_uid === null
            : false
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored AgentSession Attention source binding is invalid");
      }
      if (row.ask_uid !== null) {
        const ask = readRequired(database, 
          "asks",
          "ask_uid",
          row.ask_uid,
          AskSchema);
        if (
          ask.state !== AskState.PENDING ||
          ask.spaceUid !== agentSession.spaceUid ||
          ask.threadUid !== agentSession.threadUid
        ) {
          throw new DurableLedgerInvariantError(
            "WAITING_ASK Attention source has no exact pending Ask");
        }
      }
      return {
        agentSession,
        stateChangedAt,
        ...(row.turn_uid === null ? {} : { turnUid: row.turn_uid }),
        ...(row.dispatch_uid === null
          ? {}
          : { dispatchUid: row.dispatch_uid }),
        ...(row.ask_uid === null ? {} : { pendingAskUid: row.ask_uid }),
      };
    });
  }

export function ledgerAttentionSequence(
  database: Database,
): bigint {
    const row = database
      .query("SELECT last_seq FROM attention_state WHERE singleton = 1")
      .get() as { last_seq: SQLiteBlob } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError("Attention sequence state is missing");
    }
    return decodeSequence(row.last_seq);
  }

export function ledgerMemoryStreamBoundary(
  database: Database,
  spaceUid: string,
): DurableStreamBoundary {
    const transaction = database.transaction(() => {
      requireLiveSpace(database, spaceUid);
      const lastSequence = memoryLastSequenceInsideTransaction(database, spaceUid);
      return {
        lastSequence,
        retentionFloorSequence: lastSequence === 0n ? 0n : 1n,
      } satisfies DurableStreamBoundary;
    });
    return transaction.deferred();
  }

export function ledgerReplayMemoryPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    requireLiveSpace(database, spaceUid);
    return replayMemoryPage(database, spaceUid, fromSequence, limit, throughSequence);
  }

export function ledgerReplayAcceptedMemorySubscriptionPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return replayMemoryPage(database, spaceUid, fromSequence, limit, throughSequence);
  }

export function ledgerWriteMemoryEntryIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof WriteMemoryEntryResponseSchema> | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (!bytesEqual(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== WriteMemoryEntryResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored WriteMemoryEntry idempotency result type is invalid");
    }
    return fromBinary(WriteMemoryEntryResponseSchema, existing.result);
  }

export function ledgerFindCurrentMemoryEntryByKey(
  database: Database,
  spaceUid: string,
  key: string,
): MemoryEntry | undefined {
    requireLiveSpace(database, spaceUid);
    return currentMemoryEntryForKey(database, spaceUid, key);
  }

export function ledgerMemoryAt(
  database: Database,
  spaceUid: string,
  sequence: bigint,
): DurableMemoryProjection {
    requireUID(spaceUid, "space_uid");
    if (sequence < 0n || sequence > MAX_UINT64) {
      throw new DurableLedgerInvariantError(
        "memory snapshot sequence is outside uint64 range");
    }
    requireLiveSpace(database, spaceUid);
    const lastSequence = memoryLastSequenceInsideTransaction(database, spaceUid);
    if (sequence > lastSequence) {
      throw new DurableLedgerInvariantError(
        "memory snapshot sequence is newer than the retained memory stream");
    }
    const rows = database
      .query(
        "SELECT envelope FROM memory_events WHERE space_uid = ? AND seq <= ? ORDER BY seq")
      .all(spaceUid, encodeSequence(sequence)) as Array<{ envelope: SQLiteBlob }>;
    return projectMemory(
      rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope)),
      sequence);
  }

export function ledgerArchiveMemoryEntryIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof ArchiveMemoryEntryResponseSchema> | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (!bytesEqual(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== ArchiveMemoryEntryResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored ArchiveMemoryEntry idempotency result type is invalid");
    }
    return fromBinary(ArchiveMemoryEntryResponseSchema, existing.result);
  }

export function ledgerFindAskAuthorizationSpaceUid(
  database: Database,
  askUid: string,
): string | undefined {
    requireTypedUID(askUid, "ask", "ask_uid");
    const row = database.query(
      "SELECT space_uid FROM asks WHERE ask_uid = ?").get(askUid) as { space_uid: string } | null;
    return row?.space_uid;
  }

export function ledgerListAsksAt(
  database: Database,
  askStorageLimits: AskStorageLimits,
  query: DurableAskPageQuery,
): readonly Ask[] {
    const transaction = database.transaction(() =>
      listAsksAtInsideTransaction(database, askStorageLimits, query)
    );
    return transaction.deferred();
  }

export function ledgerFindTurnSpaceUid(
  database: Database,
  turnUid: string,
): string | undefined {
    requireUID(turnUid, "turn_uid");
    const row = database.query(
      `SELECT space_uid FROM turns WHERE turn_uid = ?`).get(turnUid) as { space_uid: string } | null;
    if (row === null) return undefined;
    requireUID(row.space_uid, "Turn.space_uid");
    return row.space_uid;
  }
