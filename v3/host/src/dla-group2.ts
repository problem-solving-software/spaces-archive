/**
 * Public ledger operations extracted from DurableSpaceLedgerRepository.

 * The class keeps every public method as a thin delegating wrapper with its exact
 * original signature, so all importers are unaffected.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AutonomySessionSchema,
  AutonomyState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  bytesEqual,
  compareAutonomySessionOrderKey,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireTerminalExecutionLeaseState,
  requireTypedUID,
  requireUID,
  sha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  grantAuditSequenceInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionPageQuery,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  AutonomySessionPage,
} from "./durable-space-ledger.ts";

import {
  AutonomySessionSnapshot,
  MAXIMUM_AUTONOMY_SESSION_PAGE_SIZE,
} from "./durable-space-ledger.ts";

export function ledgerListPendingAutonomyGenerationTeardowns(
  database: Database,
): readonly AutonomyGenerationTeardownRequest[] {
    const rows = database.query(
      `SELECT execution_lease_uid, autonomy_session_uid, worker_generation,
              terminal_state,
              ending_sha256, request_sha256
       FROM autonomy_generation_teardowns
       WHERE receipt_sha256 IS NULL
       ORDER BY execution_lease_uid`).all() as Array<{
      execution_lease_uid: string;
      autonomy_session_uid: string;
      worker_generation: SQLiteBlob;
      terminal_state: number;
      ending_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
    }>;
    return rows.map((row) => ({
      autonomySessionUid: row.autonomy_session_uid,
      executionLeaseUid: row.execution_lease_uid,
      workerGeneration: decodeSequence(row.worker_generation),
      terminalState: requireTerminalExecutionLeaseState(row.terminal_state),
      endingSha256: Uint8Array.from(row.ending_sha256),
      requestSha256: Uint8Array.from(row.request_sha256),
    }));
  }

export function ledgerFindAutonomyGenerationTeardown(
  database: Database,
  executionLeaseUid: string,
): AutonomyGenerationTeardownRequest | AutonomyGenerationTeardownReceipt | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = database.query(
      `SELECT autonomy_session_uid, worker_generation, terminal_state,
              ending_sha256, request_sha256,
              native_proof, observed_at, confirmed_at, receipt_sha256
       FROM autonomy_generation_teardowns
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      autonomy_session_uid: string;
      worker_generation: SQLiteBlob;
      terminal_state: number;
      ending_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
      native_proof: SQLiteBlob | null;
      observed_at: SQLiteBlob | null;
      confirmed_at: SQLiteBlob | null;
      receipt_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    const request: AutonomyGenerationTeardownRequest = {
      autonomySessionUid: row.autonomy_session_uid,
      executionLeaseUid,
      workerGeneration: decodeSequence(row.worker_generation),
      terminalState: requireTerminalExecutionLeaseState(row.terminal_state),
      endingSha256: Uint8Array.from(row.ending_sha256),
      requestSha256: Uint8Array.from(row.request_sha256),
    };
    if (
      row.native_proof === null ||
      row.observed_at === null ||
      row.confirmed_at === null ||
      row.receipt_sha256 === null
    ) {
      if (
        row.native_proof !== null ||
        row.observed_at !== null ||
        row.confirmed_at !== null ||
        row.receipt_sha256 !== null
      ) {
        throw new DurableLedgerInvariantError(
          "autonomy generation teardown receipt is partial");
      }
      return request;
    }
    return {
      ...request,
      nativeProof: Uint8Array.from(row.native_proof),
      observedAt: decodeStoredCanonical(
        TimestampSchema,
        row.observed_at,
        "autonomy generation teardown observed_at is invalid"),
      confirmedAt: decodeStoredCanonical(
        TimestampSchema,
        row.confirmed_at,
        "autonomy generation teardown confirmed_at is invalid"),
      receiptSha256: Uint8Array.from(row.receipt_sha256),
    };
  }

export function ledgerAutonomySessionAt(
  database: Database,
  autonomySessionUid: string,
  snapshotSequence?: bigint,
): AutonomySessionSnapshot {
    requireTypedUID(
      autonomySessionUid,
      "aut",
      "autonomy_session_uid");
    if (
      snapshotSequence !== undefined &&
      (
        snapshotSequence < 0n ||
        snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
      )
    ) {
      throw new DurableLedgerInvariantError(
        "AutonomySession snapshot sequence is invalid");
    }
    const transaction = database.transaction(() => {
      const currentSequence = grantAuditSequenceInsideTransaction(database);
      const sequence = snapshotSequence ?? currentSequence;
      if (sequence > currentSequence) {
        throw new DurableLedgerInvariantError(
          "AutonomySession snapshot sequence is newer than the Grant audit");
      }
      const encodedSequence = encodeSequence(sequence);
      const row = database.query(
        `SELECT version.message, version.message_sha256,
                start.space_uid, start.message AS start_message,
                start.message_sha256 AS start_message_sha256
         FROM autonomy_session_versions AS version
         JOIN autonomy_sessions AS start
           ON start.autonomy_session_uid = version.autonomy_session_uid
         WHERE version.autonomy_session_uid = ?
           AND version.valid_from_audit_seq <= ?
           AND (
             version.valid_to_audit_seq IS NULL OR
             version.valid_to_audit_seq > ?
           )`).get(
        autonomySessionUid,
        encodedSequence,
        encodedSequence) as {
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        space_uid: string;
        start_message: SQLiteBlob;
        start_message_sha256: SQLiteBlob;
      } | null;
      if (row === null) {
        return { snapshotSequence: sequence };
      }
      const session = decodeStoredCanonical(
        AutonomySessionSchema,
        row.message,
        "stored AutonomySession snapshot is invalid");
      const start = decodeStoredCanonical(
        AutonomySessionSchema,
        row.start_message,
        "stored AutonomySession start is invalid");
      if (
        session.autonomySessionUid !== autonomySessionUid ||
        session.spaceUid !== row.space_uid ||
        start.autonomySessionUid !== autonomySessionUid ||
        start.spaceUid !== row.space_uid ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        !bytesEqual(
          row.start_message_sha256,
          sha256(row.start_message))
      ) {
        throw new DurableLedgerInvariantError(
          "AutonomySession snapshot projection is invalid");
      }
      return {
        session: clone(AutonomySessionSchema, session),
        snapshotSequence: sequence,
      };
    });
    return transaction.deferred();
  }

export function ledgerFindAutonomySessionAuthorizationScope(
  database: Database,
  autonomySessionUid: string,
): | { readonly hostWide: true }
    | { readonly spaceUid: string }
    | undefined {
    requireTypedUID(
      autonomySessionUid,
      "aut",
      "autonomy_session_uid");
    const row = database.query(
      `SELECT space_uid, message, message_sha256
       FROM autonomy_sessions
       WHERE autonomy_session_uid = ?`).get(autonomySessionUid) as {
      space_uid: string;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    try {
      const session = decodeStoredCanonical(
        AutonomySessionSchema,
        row.message,
        "stored AutonomySession authorization scope is invalid");
      if (
        session.autonomySessionUid !== autonomySessionUid ||
        session.spaceUid !== row.space_uid ||
        !bytesEqual(row.message_sha256, sha256(row.message))
      ) {
        return { hostWide: true };
      }
      requireTypedUID(
        row.space_uid,
        "spc",
        "stored AutonomySession authorization Space");
      return { spaceUid: row.space_uid };
    } catch {
      // Corrupt metadata cannot become an unauthorized point-read oracle.
      // Host-wide authorization is the deny-safe fallback; an authorized
      // caller still encounters full version/projection validation below.
      return { hostWide: true };
    }
  }

export function ledgerListAutonomySessionPage(
  database: Database,
  query: AutonomySessionPageQuery,
): AutonomySessionPage {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit <= 0 ||
      query.limit > MAXIMUM_AUTONOMY_SESSION_PAGE_SIZE
    ) {
      throw new DurableLedgerInvariantError(
        "AutonomySession page limit is invalid");
    }
    const validStates = new Set([
      AutonomyState.ACTIVE,
      AutonomyState.COMPLETED,
      AutonomyState.EXPIRED,
      AutonomyState.REVOKED,
      AutonomyState.SUPERSEDED,
    ]);
    if (
      query.states.length === 0 ||
      query.states.some((state) => !validStates.has(state)) ||
      new Set(query.states).size !== query.states.length
    ) {
      throw new DurableLedgerInvariantError(
        "AutonomySession page states must be nonempty, valid, and duplicate-free");
    }
    if (query.spaceUid !== undefined) {
      requireTypedUID(query.spaceUid, "spc", "space_uid");
    }
    if (query.delegatePrincipalUid !== undefined) {
      requireTypedUID(
        query.delegatePrincipalUid,
        "pri",
        "delegate_principal_uid");
    }
    if (query.after !== undefined) {
      requireTypedUID(
        query.after.autonomySessionUid,
        "aut",
        "AutonomySession page continuation uid");
      if (
        query.after.startedAuditSequence <= 0n ||
        query.after.startedAuditSequence > MAX_ASSIGNABLE_SEQUENCE ||
        query.snapshotSequence === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "AutonomySession page continuation is invalid");
      }
    }
    if (
      query.snapshotSequence !== undefined &&
      (
        query.snapshotSequence < 0n ||
        query.snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
      )
    ) {
      throw new DurableLedgerInvariantError(
        "AutonomySession page snapshot sequence is invalid");
    }
    const transaction = database.transaction(() => {
      const currentSequence = grantAuditSequenceInsideTransaction(database);
      const sequence = query.snapshotSequence ?? currentSequence;
      if (sequence > currentSequence) {
        throw new DurableLedgerInvariantError(
          "AutonomySession page snapshot is newer than the Grant audit");
      }
      const encodedSequence = encodeSequence(sequence);
      const statePlaceholders = query.states.map(() => "?").join(", ");
      const afterSequence = query.after === undefined
        ? null
        : encodeSequence(query.after.startedAuditSequence);
      const rows = database.query(
        `SELECT version.autonomy_session_uid, version.state, version.message,
                version.message_sha256,
                start.space_uid, start.delegate_principal_uid,
                start.started_audit_seq
         FROM autonomy_session_versions AS version
         JOIN autonomy_sessions AS start
           ON start.autonomy_session_uid = version.autonomy_session_uid
         WHERE version.valid_from_audit_seq <= ?
           AND (
             version.valid_to_audit_seq IS NULL OR
             version.valid_to_audit_seq > ?
           )
           AND version.state IN (${statePlaceholders})
           AND (? IS NULL OR start.space_uid = ?)
           AND (? IS NULL OR start.delegate_principal_uid = ?)
           AND (
             ? IS NULL OR
             start.started_audit_seq > ? OR
             (
               start.started_audit_seq = ? AND
               version.autonomy_session_uid > ?
             )
           )
         ORDER BY start.started_audit_seq,
                  version.autonomy_session_uid COLLATE BINARY
         LIMIT ?`).all(
        encodedSequence,
        encodedSequence,
        ...query.states,
        query.spaceUid ?? null,
        query.spaceUid ?? null,
        query.delegatePrincipalUid ?? null,
        query.delegatePrincipalUid ?? null,
        afterSequence,
        afterSequence,
        afterSequence,
        query.after?.autonomySessionUid ?? null,
        query.limit + 1) as Array<{
        autonomy_session_uid: string;
        state: number;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        space_uid: string;
        delegate_principal_uid: string;
        started_audit_seq: SQLiteBlob;
      }>;
      const states = new Set(query.states);
      const matching = rows.map((row) => {
        const session = decodeStoredCanonical(
          AutonomySessionSchema,
          row.message,
          "stored AutonomySession page revision is invalid");
        if (
          session.autonomySessionUid !== row.autonomy_session_uid ||
          session.spaceUid !== row.space_uid ||
          session.delegatePrincipalUid !== row.delegate_principal_uid ||
          session.state !== row.state ||
          !states.has(session.state) ||
          !bytesEqual(row.message_sha256, sha256(row.message)) ||
          (
            query.after !== undefined &&
            compareAutonomySessionOrderKey(
              {
                startedAuditSequence: decodeSequence(
                  row.started_audit_seq),
                autonomySessionUid: session.autonomySessionUid,
              },
              query.after) <= 0
          )
        ) {
          throw new DurableLedgerInvariantError(
            "AutonomySession page projection is invalid");
        }
        return {
          session,
          order: {
            startedAuditSequence: decodeSequence(row.started_audit_seq),
            autonomySessionUid: session.autonomySessionUid,
          },
        };
      });
      const page = matching.slice(0, query.limit);
      const sessions = page.map(({ session }) =>
        clone(AutonomySessionSchema, session)
      );
      const orders = page.map(({ order }) => order);
      const last = page.at(-1);
      return {
        sessions,
        orders,
        snapshotSequence: sequence,
        ...(matching.length > sessions.length && last !== undefined
          ? { next: last.order }
          : {}),
      };
    });
    return transaction.deferred();
  }
