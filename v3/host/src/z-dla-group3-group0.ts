import {
  Database,
} from "bun:sqlite";
import {
  clone,
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  ReadCursor,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  BeginPttResponse,
  CommitPttResponse,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  BeginPttResponseSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  AutonomySessionSchema,
  AutonomyState,
  GrantSchema,
  ReadCursorSchema,
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  BindAgentSessionProviderResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  BindAgentSessionProviderRequestSchema,
  BindAgentSessionProviderResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  autonomySessionEffectiveDeadline,
  bytesEqual,
  compareReadCursorOrder,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  normalizeSQLiteError,
  requireSpace,
  requireUID,
  sameBeginPttRequest,
  sameCommitPttRequest,
  sameTimestampColumns,
  sha256,
  validateParticipant,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
  requireLiveSpace,
  requireMutableSpace,
} from "./durable-space-ledger-kernel.ts";
import {
  replayPage,
  storeParticipant,
  executionLeaseRow,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

import {
  DurableAuthorityExpiryDeadline,
} from "./durable-space-ledger.ts";

export function ledgerTrustedNow(
  _database: Database,
  clock: () => Date,
): Date {
    const value = clock();
    if (!Number.isFinite(value.getTime())) {
      throw new DurableLedgerInvariantError("Host clock returned an invalid instant");
    }
    return new Date(value.getTime());
  }

export function ledgerJournalMode(
  database: Database,
): string {
    const row = database.query("PRAGMA journal_mode").get() as
      | Record<string, unknown>
      | null;
    return String(row === null ? "" : Object.values(row)[0]);
  }

export function ledgerIntegrityCheck(
  database: Database,
): string {
    const row = database.query("PRAGMA integrity_check").get() as
      | Record<string, unknown>
      | null;
    return String(row === null ? "" : Object.values(row)[0]);
  }

export function ledgerBeginPttIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): BeginPttResponse | undefined {
    const existing = database.query(
      `SELECT request, result_type, result FROM idempotency_results
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
      idempotency.principalUid,
      idempotency.method,
      idempotency.key) as {
      request: SQLiteBlob;
      result_type: string;
      result: SQLiteBlob;
    } | null;
    if (existing === null) return undefined;
    if (!sameBeginPttRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== BeginPttResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored BeginPtt idempotency result type is invalid");
    }
    return fromBinary(BeginPttResponseSchema, existing.result);
  }

export function ledgerCommitPttIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): CommitPttResponse | undefined {
    const existing = database.query(
      `SELECT request, result_type, result FROM idempotency_results
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
      idempotency.principalUid,
      idempotency.method,
      idempotency.key) as {
      request: SQLiteBlob;
      result_type: string;
      result: SQLiteBlob;
    } | null;
    if (existing === null) return undefined;
    if (!sameCommitPttRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== CommitPttResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored CommitPtt idempotency result type is invalid");
    }
    return fromBinary(CommitPttResponseSchema, existing.result);
  }

export function ledgerAdmitParticipant(
  database: Database,
  spaceUid: string,
  participant: Participant,
): void {
    requireUID(spaceUid, "space_uid");
    requireUID(participant.participantUid, "participant_uid");
    validateParticipant(participant);
    const transaction = database.transaction(() => {
      requireMutableSpace(database, spaceUid);
      storeParticipant(database, participant);
      database
        .query(
          "INSERT INTO space_participants(space_uid, participant_uid) VALUES (?, ?) ON CONFLICT(space_uid, participant_uid) DO NOTHING")
        .run(spaceUid, participant.participantUid);
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFindAgentSessionProviderBinding(
  database: Database,
  agentSessionUid: string,
): BindAgentSessionProviderResponse | undefined {
    requireUID(agentSessionUid, "agent_session_uid");
    const row = database.query(
      `SELECT execution_lease_uid, harness_ref, provider_ref, provider_session_ref,
              provider_session_persistence, provider_state_ref, idempotency_key,
              request_sha256, request, response, bound_at
       FROM agent_session_provider_bindings WHERE agent_session_uid = ?`).get(agentSessionUid) as {
      execution_lease_uid: string;
      harness_ref: string;
      provider_ref: string;
      provider_session_ref: string;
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
      BindAgentSessionProviderRequestSchema,
      row.request,
      "stored AgentSession provider binding request is invalid");
    const response = decodeStoredCanonical(
      BindAgentSessionProviderResponseSchema,
      row.response,
      "stored AgentSession provider binding response is invalid");
    const boundAt = decodeStoredCanonical(
      TimestampSchema,
      row.bound_at,
      "stored AgentSession provider binding timestamp is invalid");
    const boundSession = response.agentSession;
    const currentSession = readRequired(database, 
      "agent_sessions",
      "agent_session_uid",
      agentSessionUid,
      AgentSessionSchema);
    const establishingLease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      executionLeaseRow(database, row.execution_lease_uid).message,
      "stored AgentSession provider binding lease is invalid");
    if (
      boundSession === undefined ||
      boundSession.updatedAt === undefined ||
      boundSession.agentSessionUid !== agentSessionUid ||
      boundSession.harnessRef !== row.harness_ref ||
      boundSession.providerRef !== row.provider_ref ||
      boundSession.providerSessionRef !== row.provider_session_ref ||
      boundSession.providerSessionPersistence !== row.provider_session_persistence ||
      boundSession.providerStateRef !== (row.provider_state_ref ?? undefined) ||
      !equals(TimestampSchema, boundSession.updatedAt, boundAt) ||
      request.executionLeaseUid !== row.execution_lease_uid ||
      request.providerSessionRef !== row.provider_session_ref ||
      request.providerSessionPersistence !== row.provider_session_persistence ||
      request.idempotencyKey !== row.idempotency_key ||
      !bytesEqual(
        row.request_sha256,
        createHash("sha256").update(row.request).digest()) ||
      currentSession.harnessRef !== row.harness_ref ||
      currentSession.providerRef !== row.provider_ref ||
      currentSession.providerSessionRef !== row.provider_session_ref ||
      currentSession.providerSessionPersistence !== row.provider_session_persistence ||
      currentSession.providerStateRef !== (row.provider_state_ref ?? undefined) ||
      establishingLease.agentSessionUid !== agentSessionUid
    ) {
      throw new DurableLedgerInvariantError(
        "stored AgentSession provider binding is inconsistent");
    }
    return response;
  }

export function ledgerFindAgentSession(
  database: Database,
  agentSessionUid: string,
): AgentSession | undefined {
    const row = database.query(
      "SELECT message FROM agent_sessions WHERE agent_session_uid = ?").get(agentSessionUid) as { message: SQLiteBlob } | null;
    return row === null ? undefined : fromBinary(AgentSessionSchema, row.message);
  }

export function ledgerLastSequence(
  database: Database,
  spaceUid: string,
): bigint {
    requireLiveSpace(database, spaceUid);
    const row = database
      .query("SELECT last_seq FROM stream_heads WHERE space_uid = ?")
      .get(spaceUid) as { last_seq: SQLiteBlob } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError(`Space does not exist: ${spaceUid}`);
    }
    return decodeSequence(row.last_seq);
  }

export function ledgerReplayPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    requireLiveSpace(database, spaceUid);
    return replayPage(database, spaceUid, fromSequence, limit, throughSequence);
  }

export function ledgerReplayAcceptedSubscriptionPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return replayPage(database, spaceUid, fromSequence, limit, throughSequence);
  }

export function ledgerListReadCursors(
  database: Database,
  spaceUid: string,
  threadUid?: string,
): readonly ReadCursor[] {
    requireLiveSpace(database, spaceUid);
    if (threadUid !== undefined) {
      requireUID(threadUid, "ReadCursor.thread_uid");
      const thread = readRequired(database, 
        "threads",
        "thread_uid",
        threadUid,
        ThreadSchema);
      requireSpace(thread.spaceUid, spaceUid, "ReadCursor Thread");
    }
    const rows = (threadUid === undefined
      ? database
        .query("SELECT message FROM read_cursors WHERE space_uid = ?")
        .all(spaceUid)
      : database
        .query(
          "SELECT message FROM read_cursors WHERE space_uid = ? AND thread_uid = ?")
        .all(spaceUid, threadUid)) as Array<{ message: SQLiteBlob }>;
    return rows
      .map(({ message }) => fromBinary(ReadCursorSchema, message))
      .sort(compareReadCursorOrder);
  }

export function ledgerFindParticipant(
  database: Database,
  participantUid: string,
): Participant | undefined {
    return readOptional(database, 
      "participants",
      "participant_uid",
      participantUid,
      ParticipantSchema);
  }

export function ledgerNextAuthorityExpiryDeadline(
  database: Database,
): DurableAuthorityExpiryDeadline | undefined {
    const transaction = database.transaction(() => {
      const autonomyRow = database.query(
        `SELECT live.autonomy_session_uid, live.current_message,
                live.current_message_sha256,
                live.effective_deadline_seconds,
                live.effective_deadline_nanos
         FROM autonomy_session_liveness AS live
         WHERE live.state = ?
         ORDER BY live.effective_deadline_seconds,
                  live.effective_deadline_nanos,
                  live.autonomy_session_uid COLLATE BINARY
         LIMIT 1`).get(AutonomyState.ACTIVE) as {
        autonomy_session_uid: string;
        current_message: SQLiteBlob;
        current_message_sha256: SQLiteBlob;
        effective_deadline_seconds: number;
        effective_deadline_nanos: number;
      } | null;
      let autonomy:
        Extract<DurableAuthorityExpiryDeadline, {
          readonly source: "autonomySession";
        }> | undefined;
      if (autonomyRow !== null) {
        const session = decodeStoredCanonical(
          AutonomySessionSchema,
          autonomyRow.current_message,
          "stored deadline AutonomySession is invalid");
        const expiresAt = autonomySessionEffectiveDeadline(session);
        if (
          session.autonomySessionUid !==
            autonomyRow.autonomy_session_uid ||
          session.state !== AutonomyState.ACTIVE ||
          !sameTimestampColumns(
            expiresAt,
            autonomyRow.effective_deadline_seconds,
            autonomyRow.effective_deadline_nanos) ||
          !bytesEqual(
            autonomyRow.current_message_sha256,
            sha256(autonomyRow.current_message))
        ) {
          throw new DurableLedgerInvariantError(
            "next AutonomySession deadline projection is invalid");
        }
        autonomy = {
          source: "autonomySession",
          authorityUid: session.autonomySessionUid,
          expiresAt: clone(TimestampSchema, expiresAt),
        };
      }
      const grantRow = database.query(
        `SELECT grant_uid, message, message_sha256,
                expires_seconds, expires_nanos
         FROM grants
         WHERE terminal_audit_seq IS NULL
           AND expires_seconds IS NOT NULL
         ORDER BY expires_seconds, expires_nanos,
                  grant_uid COLLATE BINARY
         LIMIT 1`).get() as {
        grant_uid: string;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        expires_seconds: number;
        expires_nanos: number;
      } | null;
      let grant:
        Extract<DurableAuthorityExpiryDeadline, {
          readonly source: "grant";
        }> | undefined;
      if (grantRow !== null) {
        const message = decodeStoredCanonical(
          GrantSchema,
          grantRow.message,
          "stored deadline Grant is invalid");
        if (
          message.grantUid !== grantRow.grant_uid ||
          message.revokedAt !== undefined ||
          message.expiresAt === undefined ||
          !sameTimestampColumns(
            message.expiresAt,
            grantRow.expires_seconds,
            grantRow.expires_nanos) ||
          !bytesEqual(grantRow.message_sha256, sha256(grantRow.message))
        ) {
          throw new DurableLedgerInvariantError(
            "next Grant deadline projection is invalid");
        }
        grant = {
          source: "grant",
          authorityUid: message.grantUid,
          expiresAt: clone(TimestampSchema, message.expiresAt),
        };
      }
      if (autonomy === undefined) return grant;
      if (grant === undefined) return autonomy;
      return compareTimestamps(autonomy.expiresAt, grant.expiresAt) <= 0
        ? autonomy
        : grant;
    });
    try {
      return transaction.deferred();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }
