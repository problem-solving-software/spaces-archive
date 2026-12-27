/**
 * Versioned SQLite schema history for the durable space ledger, v1 to v87.

 * Extracted verbatim from DurableSpaceLedgerRepository#migrate(). Migrations run in
 * strict version order; the sequence is NOT organised by domain and must not be
 * reordered. Behaviour and emitted DDL are unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AskSchema,
  AskState,
  AutonomySessionSchema,
  AutonomyState,
  DispatchStatus,
  DispatchSchema,
  GrantScopeSchema,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  BudgetSchema,
  BudgetWindowKind,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  WorkAttemptSchema,
  WorkAttemptState,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";
import {
  agentTurnAskResolutionSourceSha256,
  askExpiryScheduleDigest,
  autonomySessionEffectiveDeadline,
  budgetThresholdMarkerDigest,
  budgetWindowDigest,
  bytesEqual,
  compareUtf8,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  grantScopeKindCode,
  pendingAskInventoryWitness,
  requireMessage,
  sha256,
  terminalDispatch,
  terminalDispatchSnapshot,
  timestampDate,
  validateExecutionLeaseWorkerGenerationSealSchema,
  validateStoredBudgetShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import { validateHarnessEnrollmentSchema } from "./durable-harness-enrollment-schema.ts";
import {
  grantAuditSequenceInsideTransaction,
  insertGrantAuditQueryProjectionInsideTransaction,
  grantAuditQueryProjectionInsideTransaction,
  readWorkItemProjection,
  projectAskQueryVersionInsideTransaction,
  insertThreadVersion,
  closeThreadVersion,
  insertUsageAccountingEntryInsideTransaction,
  insertExecutionLeaseGrantProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  appendBoardStreamEndInsideTransaction,
  insertWorkDispatchStateFloorInsideTransaction,
  projectAskTemporalMembershipsInsideTransaction,
  projectBoundWorkDispatchStateInsideTransaction,
  projectBoundWorkDispatchTerminalInsideTransaction,
  requireGrantAuditQueryRecordFrameCapacity,
} from "./durable-space-ledger-board.ts";
import {
  AGENT_TURN_ASK_SOURCE_LEGACY,
  BUDGET_BINDING_LIFECYCLE_SCHEMA_V35_SHA256,
  BUDGET_OVERRIDE_SCHEMA_V36_SHA256,
  BUDGET_SCHEMA_V28_SHA256,
  BUDGET_SNAPSHOT_SCHEMA_V30_SHA256,
  BUDGET_SNAPSHOT_SCHEMA_V31_SHA256,
  BUDGET_THRESHOLD_SCHEMA_V34_SHA256,
  DISPATCH_AGGREGATE_SCHEMA_V29_SHA256,
  SCHEMA_VERSION,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function migrate(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  grantAuditEventMaxFrameBytes: number | undefined,
): void {
  let version = Number(
    (database.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version,
  );
  if (version > SCHEMA_VERSION) {
    throw new DurableLedgerInvariantError(
      `database schema ${version} is newer than supported ${SCHEMA_VERSION}`,
    );
  }
  if (version === 0) {
    const bootstrap = database.transaction(() => {
      database.exec(`
      CREATE TABLE spaces (
        space_uid TEXT PRIMARY KEY NOT NULL,
        message BLOB NOT NULL
      ) STRICT;
      CREATE TABLE participants (
        participant_uid TEXT PRIMARY KEY NOT NULL,
        message BLOB NOT NULL
      ) STRICT;
      CREATE TABLE space_participants (
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
        PRIMARY KEY(space_uid, participant_uid)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE stream_heads (
        space_uid TEXT PRIMARY KEY NOT NULL REFERENCES spaces(space_uid),
        last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
      ) STRICT;
      CREATE TABLE space_ledger (
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        seq BLOB NOT NULL CHECK(length(seq) = 8),
        envelope BLOB NOT NULL,
        PRIMARY KEY(space_uid, seq)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE threads (
        thread_uid TEXT PRIMARY KEY NOT NULL,
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        message BLOB NOT NULL
      ) STRICT;
      CREATE INDEX threads_space ON threads(space_uid, thread_uid);
      CREATE TABLE turns (
        turn_uid TEXT PRIMARY KEY NOT NULL,
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        message BLOB NOT NULL
      ) STRICT;
      CREATE INDEX turns_space ON turns(space_uid, turn_uid);
      CREATE TABLE dispatches (
        dispatch_uid TEXT PRIMARY KEY NOT NULL,
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        message BLOB NOT NULL
      ) STRICT;
      CREATE INDEX dispatches_space ON dispatches(space_uid, dispatch_uid);
      CREATE TABLE annotations (
        turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
        kind INTEGER NOT NULL,
        participant_uid TEXT NOT NULL,
        reaction_key TEXT NOT NULL,
        message BLOB NOT NULL,
        PRIMARY KEY(turn_uid, kind, participant_uid, reaction_key)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE asks (
        ask_uid TEXT PRIMARY KEY NOT NULL,
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        message BLOB NOT NULL
      ) STRICT;
      CREATE INDEX asks_space ON asks(space_uid, ask_uid);
      PRAGMA user_version = 1;
    `);
    });
    bootstrap.immediate();
    version = 1;
  }
  if (version === 1) {
    const migrateV2 = database.transaction(() => {
      database.exec(`
        CREATE TABLE idempotency_results (
          principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request BLOB NOT NULL,
          result_type TEXT NOT NULL,
          result BLOB NOT NULL,
          PRIMARY KEY(principal_uid, method, idempotency_key)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE thread_versions (
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL,
          valid_from_seq BLOB NOT NULL CHECK(length(valid_from_seq) = 8),
          valid_to_seq BLOB CHECK(valid_to_seq IS NULL OR length(valid_to_seq) = 8),
          message BLOB NOT NULL,
          PRIMARY KEY(space_uid, thread_uid, valid_from_seq)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX thread_versions_snapshot
          ON thread_versions(space_uid, valid_from_seq, valid_to_seq, thread_uid);
      `);
      const rows = database
        .query("SELECT envelope FROM space_ledger ORDER BY space_uid, seq")
        .all() as Array<{ envelope: SQLiteBlob }>;
      for (const { envelope: bytes } of rows) {
        const envelope = fromBinary(EventEnvelopeSchema, bytes);
        if (envelope.event.case !== "ledger") continue;
        const event = envelope.event.value.event;
        if (event.case === "threadCreated") {
          const thread = requireMessage(event.value.thread, "ThreadCreated.thread");
          insertThreadVersion(database, thread, envelope.seq);
        } else if (event.case === "threadUpdated") {
          const thread = requireMessage(event.value.thread, "ThreadUpdated.thread");
          closeThreadVersion(database, thread.threadUid, envelope.seq);
          insertThreadVersion(database, thread, envelope.seq);
        }
      }
      database.exec("PRAGMA user_version = 2");
    });
    migrateV2.immediate();
    version = 2;
  }
  if (version === 2) {
    const migrateV3 = database.transaction(() => {
      database.exec(`
        CREATE TABLE space_tombstones (
          space_uid TEXT PRIMARY KEY NOT NULL REFERENCES spaces(space_uid),
          deleted_at BLOB NOT NULL
        ) STRICT, WITHOUT ROWID;
        PRAGMA user_version = 3;
      `);
    });
    migrateV3.immediate();
    version = 3;
  }
  if (version === 3) {
    const migrateV4 = database.transaction(() => {
      database.exec(`
        CREATE TABLE read_cursors (
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          message BLOB NOT NULL,
          PRIMARY KEY(participant_uid, thread_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX read_cursors_space
          ON read_cursors(space_uid, participant_uid, thread_uid);
        CREATE TABLE attention_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO attention_state(singleton, last_seq)
          VALUES (1, X'0000000000000000');
        PRAGMA user_version = 4;
      `);
    });
    migrateV4.immediate();
    version = 4;
  }
  if (version === 4) {
    const migrateV5 = database.transaction(() => {
      database.exec(`
        CREATE TABLE memory_entries (
          memory_entry_uid TEXT PRIMARY KEY NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          message BLOB NOT NULL
        ) STRICT;
        CREATE INDEX memory_entries_space
          ON memory_entries(space_uid, memory_entry_uid);
        CREATE TABLE memory_stream_heads (
          space_uid TEXT PRIMARY KEY NOT NULL REFERENCES spaces(space_uid),
          last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO memory_stream_heads(space_uid, last_seq)
          SELECT space_uid, X'0000000000000000' FROM spaces;
        CREATE TABLE memory_events (
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          seq BLOB NOT NULL CHECK(length(seq) = 8),
          envelope BLOB NOT NULL,
          PRIMARY KEY(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        PRAGMA user_version = 5;
      `);
    });
    migrateV5.immediate();
    version = 5;
  }
  if (version === 5) {
    const migrateV6 = database.transaction(() => {
      database.exec(`
        CREATE TABLE artifacts (
          artifact_uid TEXT PRIMARY KEY NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          message BLOB NOT NULL
        ) STRICT;
        CREATE INDEX artifacts_space ON artifacts(space_uid, artifact_uid);
        CREATE TABLE artifact_blobs (
          content_sha256 BLOB PRIMARY KEY NOT NULL CHECK(length(content_sha256) = 32),
          bytes BLOB NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE artifact_versions (
          artifact_uid TEXT NOT NULL REFERENCES artifacts(artifact_uid),
          version INTEGER NOT NULL CHECK(version > 0),
          message BLOB NOT NULL,
          content_sha256 BLOB NOT NULL CHECK(length(content_sha256) = 32),
          size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
          content_evicted INTEGER NOT NULL CHECK(content_evicted IN (0, 1)),
          PRIMARY KEY(artifact_uid, version)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX artifact_versions_content
          ON artifact_versions(content_sha256, content_evicted);
        CREATE TABLE transfers (
          transfer_uid TEXT PRIMARY KEY NOT NULL,
          principal_uid TEXT NOT NULL,
          message BLOB NOT NULL,
          domain_kind TEXT NOT NULL CHECK(domain_kind IN ('artifact_upload', 'artifact_download')),
          artifact_uid TEXT NOT NULL REFERENCES artifacts(artifact_uid),
          artifact_version INTEGER,
          media_type TEXT,
          turn_uid TEXT,
          dispatch_uid TEXT,
          idle_timeout_ms INTEGER NOT NULL CHECK(idle_timeout_ms > 0),
          created_at_ms INTEGER NOT NULL,
          failure_code TEXT
        ) STRICT;
        CREATE TABLE transfer_chunks (
          transfer_uid TEXT NOT NULL REFERENCES transfers(transfer_uid),
          chunk_index BLOB NOT NULL CHECK(length(chunk_index) = 8),
          data BLOB NOT NULL,
          PRIMARY KEY(transfer_uid, chunk_index)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE transfer_results (
          transfer_uid TEXT PRIMARY KEY NOT NULL REFERENCES transfers(transfer_uid),
          artifact_uid TEXT NOT NULL,
          version INTEGER NOT NULL,
          FOREIGN KEY(artifact_uid, version) REFERENCES artifact_versions(artifact_uid, version)
        ) STRICT, WITHOUT ROWID;
        PRAGMA user_version = 6;
      `);
    });
    migrateV6.immediate();
    version = 6;
  }
  if (version === 6) {
    const migrateV7 = database.transaction(() => {
      database.exec(`
        CREATE TABLE transfer_payloads (
          transfer_uid TEXT PRIMARY KEY NOT NULL REFERENCES transfers(transfer_uid),
          bytes BLOB NOT NULL
        ) STRICT, WITHOUT ROWID;
        INSERT INTO transfer_payloads(transfer_uid, bytes)
          SELECT t.transfer_uid, b.bytes
          FROM transfers t
          JOIN artifact_versions v
            ON v.artifact_uid = t.artifact_uid AND v.version = t.artifact_version
          JOIN artifact_blobs b ON b.content_sha256 = v.content_sha256
          WHERE t.domain_kind = 'artifact_download';
      `);
      const missing = database.query(
        `SELECT t.transfer_uid
         FROM transfers t
         LEFT JOIN transfer_payloads p ON p.transfer_uid = t.transfer_uid
         WHERE t.domain_kind = 'artifact_download' AND p.transfer_uid IS NULL
         LIMIT 1`,
      ).get();
      if (missing !== null) {
        throw new DurableLedgerInvariantError(
          "cannot migrate a prepared download whose payload is unavailable",
        );
      }
      database.exec("PRAGMA user_version = 7");
    });
    migrateV7.immediate();
    version = 7;
  }
  if (version === 7) {
    const migrateV8 = database.transaction(() => {
      database.exec(`
        CREATE TABLE transfers_v8 (
          transfer_uid TEXT PRIMARY KEY NOT NULL,
          principal_uid TEXT NOT NULL,
          message BLOB NOT NULL,
          domain_kind TEXT NOT NULL CHECK(domain_kind IN (
            'artifact_upload', 'artifact_download', 'bundle_export', 'bundle_import'
          )),
          space_uid TEXT REFERENCES spaces(space_uid),
          artifact_uid TEXT REFERENCES artifacts(artifact_uid),
          artifact_version INTEGER,
          media_type TEXT,
          turn_uid TEXT,
          dispatch_uid TEXT,
          stage_ref TEXT,
          initiating_session_uid TEXT,
          initiating_origin TEXT CHECK(initiating_origin IS NULL OR initiating_origin IN ('loopback', 'non-loopback')),
          plaintext_confirmation_digest BLOB CHECK(
            plaintext_confirmation_digest IS NULL OR length(plaintext_confirmation_digest) = 32
          ),
          idle_timeout_ms INTEGER NOT NULL CHECK(idle_timeout_ms > 0),
          created_at_ms INTEGER NOT NULL,
          failure_code TEXT,
          CHECK(
            (domain_kind = 'artifact_upload' AND artifact_uid IS NOT NULL
              AND artifact_version IS NULL AND media_type IS NOT NULL AND space_uid IS NULL
              AND stage_ref IS NULL AND initiating_session_uid IS NULL AND initiating_origin IS NULL
              AND plaintext_confirmation_digest IS NULL)
            OR
            (domain_kind = 'artifact_download' AND artifact_uid IS NOT NULL
              AND artifact_version IS NOT NULL AND media_type IS NULL AND turn_uid IS NULL
              AND dispatch_uid IS NULL AND space_uid IS NULL AND stage_ref IS NULL
              AND initiating_session_uid IS NULL AND initiating_origin IS NULL
              AND plaintext_confirmation_digest IS NULL)
            OR
            (domain_kind = 'bundle_export' AND space_uid IS NOT NULL AND artifact_uid IS NULL
              AND artifact_version IS NULL AND media_type IS NULL AND turn_uid IS NULL
              AND dispatch_uid IS NULL AND stage_ref IS NOT NULL AND initiating_session_uid IS NULL
              AND initiating_origin IS NULL AND plaintext_confirmation_digest IS NULL)
            OR
            (domain_kind = 'bundle_import' AND space_uid IS NULL AND artifact_uid IS NULL
              AND artifact_version IS NULL AND media_type IS NULL AND turn_uid IS NULL
              AND dispatch_uid IS NULL AND stage_ref IS NOT NULL AND initiating_session_uid IS NOT NULL
              AND initiating_origin IS NOT NULL)
          )
        ) STRICT;
        CREATE INDEX transfers_space_v8 ON transfers_v8(space_uid, domain_kind, transfer_uid);
        INSERT INTO transfers_v8(
          transfer_uid, principal_uid, message, domain_kind, artifact_uid, artifact_version,
          media_type, turn_uid, dispatch_uid, idle_timeout_ms, created_at_ms, failure_code
        ) SELECT transfer_uid, principal_uid, message, domain_kind, artifact_uid, artifact_version,
          media_type, turn_uid, dispatch_uid, idle_timeout_ms, created_at_ms, failure_code
        FROM transfers;

        CREATE TABLE transfer_chunks_v8 (
          transfer_uid TEXT NOT NULL REFERENCES transfers_v8(transfer_uid),
          chunk_index BLOB NOT NULL CHECK(length(chunk_index) = 8),
          data BLOB NOT NULL,
          PRIMARY KEY(transfer_uid, chunk_index)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO transfer_chunks_v8 SELECT * FROM transfer_chunks;
        CREATE TABLE transfer_results_v8 (
          transfer_uid TEXT PRIMARY KEY NOT NULL REFERENCES transfers_v8(transfer_uid),
          artifact_uid TEXT NOT NULL,
          version INTEGER NOT NULL,
          FOREIGN KEY(artifact_uid, version) REFERENCES artifact_versions(artifact_uid, version)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO transfer_results_v8 SELECT * FROM transfer_results;
        CREATE TABLE transfer_payloads_v8 (
          transfer_uid TEXT PRIMARY KEY NOT NULL REFERENCES transfers_v8(transfer_uid),
          bytes BLOB NOT NULL
        ) STRICT, WITHOUT ROWID;
        INSERT INTO transfer_payloads_v8 SELECT * FROM transfer_payloads;

        DROP TABLE transfer_chunks;
        DROP TABLE transfer_results;
        DROP TABLE transfer_payloads;
        DROP TABLE transfers;
        ALTER TABLE transfers_v8 RENAME TO transfers;
        ALTER TABLE transfer_chunks_v8 RENAME TO transfer_chunks;
        ALTER TABLE transfer_results_v8 RENAME TO transfer_results;
        ALTER TABLE transfer_payloads_v8 RENAME TO transfer_payloads;
        CREATE UNIQUE INDEX transfers_bundle_stage
          ON transfers(stage_ref) WHERE stage_ref IS NOT NULL;
        PRAGMA user_version = 8;
      `);
      const violation = database.query("PRAGMA foreign_key_check").get();
      if (violation !== null) throw new DurableLedgerInvariantError("v8 transfer migration violates foreign keys");
    });
    migrateV8.immediate();
    version = 8;
  }
  if (version === 8) {
    const migrateV9 = database.transaction(() => {
      const columns = database.query("PRAGMA table_info(transfers)").all() as Array<{ name: string }>;
      if (!columns.some(({ name }) => name === "plaintext_confirmation_request_digest")) {
        database.exec(
          `ALTER TABLE transfers ADD COLUMN plaintext_confirmation_request_digest BLOB
           CHECK(plaintext_confirmation_request_digest IS NULL OR length(plaintext_confirmation_request_digest) = 32)`,
        );
        const legacy = database.query(
          `SELECT transfer_uid, message FROM transfers
           WHERE plaintext_confirmation_digest IS NOT NULL`,
        ).all() as Array<{ transfer_uid: string; message: SQLiteBlob }>;
        for (const row of legacy) {
          const transfer = fromBinary(TransferSchema, row.message);
          if (transfer.state === TransferState.OPEN) {
            transfer.state = TransferState.FAILED;
            database.query(
              `UPDATE transfers SET message = ?, failure_code = ?,
                 plaintext_confirmation_digest = NULL
               WHERE transfer_uid = ?`,
            ).run(
              toBinary(TransferSchema, transfer),
              "legacy_plaintext_confirmation_unbound",
              row.transfer_uid,
            );
          } else {
            database.query(
              `UPDATE transfers SET plaintext_confirmation_digest = NULL
               WHERE transfer_uid = ?`,
            ).run(row.transfer_uid);
          }
        }
      }
      const mismatchedPair = database.query(
        `SELECT 1 FROM transfers
         WHERE (plaintext_confirmation_digest IS NULL) !=
               (plaintext_confirmation_request_digest IS NULL)
         LIMIT 1`,
      ).get();
      if (mismatchedPair !== null) {
        throw new DurableLedgerInvariantError("Bundle confirmation digests must be paired");
      }
      database.exec(`
        DROP TRIGGER IF EXISTS transfers_confirmation_pair_insert;
        DROP TRIGGER IF EXISTS transfers_confirmation_pair_update;
        CREATE TRIGGER transfers_confirmation_pair_insert
        BEFORE INSERT ON transfers
        WHEN (NEW.plaintext_confirmation_digest IS NULL) !=
             (NEW.plaintext_confirmation_request_digest IS NULL)
        BEGIN
          SELECT RAISE(ABORT, 'Bundle confirmation digests must be paired');
        END;
        CREATE TRIGGER transfers_confirmation_pair_update
        BEFORE UPDATE OF plaintext_confirmation_digest, plaintext_confirmation_request_digest ON transfers
        WHEN (NEW.plaintext_confirmation_digest IS NULL) !=
             (NEW.plaintext_confirmation_request_digest IS NULL)
        BEGIN
          SELECT RAISE(ABORT, 'Bundle confirmation digests must be paired');
        END;
        PRAGMA user_version = 9;
      `);
    });
    migrateV9.immediate();
    version = 9;
  }
  if (version === 9) {
    const migrateV10 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_sessions (
          agent_session_uid TEXT PRIMARY KEY NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          message BLOB NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS agent_sessions_space_thread
          ON agent_sessions(space_uid, thread_uid, agent_session_uid);
        CREATE TABLE IF NOT EXISTS execution_leases (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL,
          agent_session_uid TEXT NOT NULL REFERENCES agent_sessions(agent_session_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          worker_ref TEXT NOT NULL,
          nonce BLOB NOT NULL,
          host_signature BLOB NOT NULL,
          expires_at BLOB NOT NULL,
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 5),
          message BLOB NOT NULL,
          consumed_at BLOB,
          completed_at BLOB,
          result_sha256 BLOB CHECK(result_sha256 IS NULL OR length(result_sha256) = 32),
          CHECK((state = 1 AND consumed_at IS NULL AND completed_at IS NULL AND result_sha256 IS NULL)
            OR (state = 2 AND consumed_at IS NOT NULL AND completed_at IS NULL AND result_sha256 IS NULL)
            OR (state = 3 AND consumed_at IS NOT NULL AND completed_at IS NOT NULL AND result_sha256 IS NOT NULL)
            OR (state IN (4, 5) AND completed_at IS NULL AND result_sha256 IS NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS execution_leases_turn_state
          ON execution_leases(turn_uid, state, execution_lease_uid);
        CREATE UNIQUE INDEX IF NOT EXISTS execution_leases_live_turn
          ON execution_leases(turn_uid) WHERE state IN (1, 2);
        PRAGMA user_version = 10;
      `);
    });
    migrateV10.immediate();
    version = 10;
  }
  if (version === 10) {
    const migrateV11 = database.transaction(() => {
      const liveLegacyLease = database.query(
        "SELECT execution_lease_uid FROM execution_leases WHERE state IN (1, 2) LIMIT 1",
      ).get() as { execution_lease_uid: string } | null;
      if (liveLegacyLease !== null) {
        throw new DurableLedgerInvariantError(
          `schema-v10 live lease lacks materialized context: ${liveLegacyLease.execution_lease_uid}`,
        );
      }
      database.exec(`
        CREATE TABLE agent_turn_executions (
          turn_uid TEXT PRIMARY KEY NOT NULL REFERENCES turns(turn_uid),
          agent_session_uid TEXT NOT NULL REFERENCES agent_sessions(agent_session_uid),
          current_execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          materialized_context_sha256 BLOB NOT NULL
            CHECK(length(materialized_context_sha256) = 32),
          materialized_context BLOB NOT NULL CHECK(length(materialized_context) > 0),
          last_progress_seq BLOB NOT NULL CHECK(length(last_progress_seq) = 8),
          UNIQUE(current_execution_lease_uid)
        ) STRICT;
        CREATE INDEX agent_turn_executions_session
          ON agent_turn_executions(agent_session_uid, turn_uid);
        CREATE TABLE agent_session_provider_bindings (
          agent_session_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          harness_ref TEXT NOT NULL,
          provider_ref TEXT NOT NULL,
          provider_session_ref TEXT NOT NULL CHECK(length(provider_session_ref) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          bound_at BLOB NOT NULL CHECK(length(bound_at) > 0),
          UNIQUE(harness_ref, provider_ref, provider_session_ref)
        ) STRICT;
        CREATE INDEX agent_session_provider_bindings_lease
          ON agent_session_provider_bindings(execution_lease_uid);
        CREATE TABLE agent_turn_progress (
          turn_uid TEXT NOT NULL REFERENCES agent_turn_executions(turn_uid),
          progress_seq BLOB NOT NULL CHECK(length(progress_seq) = 8),
          agent_session_uid TEXT NOT NULL REFERENCES agent_sessions(agent_session_uid),
          execution_lease_uid TEXT NOT NULL REFERENCES execution_leases(execution_lease_uid),
          provider_event_ref TEXT,
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB
            CHECK(committed_space_ledger_seq IS NULL OR length(committed_space_ledger_seq) = 8),
          acknowledged_at BLOB NOT NULL CHECK(length(acknowledged_at) > 0),
          PRIMARY KEY(turn_uid, progress_seq)
        ) STRICT;
        CREATE UNIQUE INDEX agent_turn_progress_provider_event
          ON agent_turn_progress(agent_session_uid, provider_event_ref)
          WHERE provider_event_ref IS NOT NULL;
        CREATE INDEX agent_turn_progress_lease
          ON agent_turn_progress(execution_lease_uid, progress_seq);
        CREATE TABLE execution_lease_completions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB NOT NULL CHECK(length(committed_space_ledger_seq) = 8),
          completed_at BLOB NOT NULL CHECK(length(completed_at) > 0)
        ) STRICT;
        CREATE INDEX execution_lease_completions_key
          ON execution_lease_completions(execution_lease_uid, idempotency_key);
        PRAGMA user_version = 11;
      `);
    });
    migrateV11.immediate();
    version = 11;
  }
  if (version === 11) {
    const migrateV12 = database.transaction(() => {
      database.exec(`
        CREATE TABLE execution_lease_interruptions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL CHECK(prior_state IN (1, 2)),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(reason_ref IN (
            'turn_cancelled', 'dispatch_cancelled', 'autonomy_stopped',
            'grant_revoked', 'approval_client_revoked', 'lease_expired',
            'wall_time_exceeded', 'host_shutdown'
          )),
          revoke_request_sha256 BLOB NOT NULL CHECK(length(revoke_request_sha256) = 32),
          revoke_request BLOB NOT NULL CHECK(length(revoke_request) > 0),
          worker_generation BLOB CHECK(worker_generation IS NULL OR length(worker_generation) = 8),
          force_at BLOB,
          interruption_sha256 BLOB
            CHECK(interruption_sha256 IS NULL OR length(interruption_sha256) = 32),
          interruption BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          CHECK((state = 5 AND reason_ref IN ('lease_expired', 'wall_time_exceeded'))
            OR (state = 4 AND reason_ref NOT IN ('lease_expired', 'wall_time_exceeded'))),
          CHECK((prior_state = 1 AND worker_generation IS NULL AND force_at IS NULL
              AND interruption_sha256 IS NULL AND interruption IS NULL)
            OR (prior_state = 2 AND length(worker_generation) = 8
              AND worker_generation != zeroblob(8) AND length(force_at) > 0
              AND length(interruption_sha256) = 32 AND length(interruption) > 0))
        ) STRICT;
        CREATE INDEX execution_lease_interruptions_state
          ON execution_lease_interruptions(state, execution_lease_uid);
        CREATE TABLE execution_lease_interruption_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          cleanup_disposition INTEGER NOT NULL CHECK(cleanup_disposition IN (1, 2)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0)
        ) STRICT;
        PRAGMA user_version = 12;
      `);
    });
    migrateV12.immediate();
    version = 12;
  }
  if (version === 12) {
    const migrateV13 = database.transaction(() => {
      database.exec(`
        ALTER TABLE execution_lease_interruption_finalizations
          RENAME TO execution_lease_interruption_finalizations_v12;
        CREATE TABLE execution_lease_interruption_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          cleanup_disposition INTEGER NOT NULL CHECK(cleanup_disposition IN (1, 2, 3)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0)
        ) STRICT;
        INSERT INTO execution_lease_interruption_finalizations(
          execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq, finalized_at
        )
        SELECT execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq, finalized_at
        FROM execution_lease_interruption_finalizations_v12;
        DROP TABLE execution_lease_interruption_finalizations_v12;
        PRAGMA user_version = 13;
      `);
    });
    migrateV13.immediate();
    version = 13;
  }
  if (version === 13) {
    const migrateV14 = database.transaction(() => {
      database.exec(`
        ALTER TABLE execution_lease_interruptions
          ADD COLUMN requesting_participant_uid TEXT
            REFERENCES participants(participant_uid);
        PRAGMA user_version = 14;
      `);
    });
    migrateV14.immediate();
    version = 14;
  }
  if (version === 14) {
    const migrateV15 = database.transaction(() => {
      database.exec(`
        CREATE TABLE execution_lease_worker_generations (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB PRIMARY KEY NOT NULL
            CHECK(length(worker_generation) = 8 AND worker_generation != zeroblob(8)),
          allocated_at BLOB NOT NULL CHECK(length(allocated_at) > 0)
        ) STRICT;
        CREATE INDEX execution_lease_worker_generations_lease
          ON execution_lease_worker_generations(execution_lease_uid, worker_generation);
        PRAGMA user_version = 15;
      `);
    });
    migrateV15.immediate();
    version = 15;
  }
  if (version === 15) {
    const migrateV16 = database.transaction(() => {
      database.exec(`
        CREATE TABLE agent_turn_provider_bindings (
          turn_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_executions(turn_uid),
          agent_session_uid TEXT NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          harness_ref TEXT NOT NULL,
          provider_ref TEXT NOT NULL,
          provider_session_ref TEXT NOT NULL CHECK(length(provider_session_ref) > 0),
          provider_turn_ref TEXT NOT NULL CHECK(length(provider_turn_ref) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          bound_at BLOB NOT NULL CHECK(length(bound_at) > 0),
          UNIQUE(harness_ref, provider_ref, provider_session_ref, provider_turn_ref)
        ) STRICT;
        CREATE INDEX agent_turn_provider_bindings_lease
          ON agent_turn_provider_bindings(execution_lease_uid);
        CREATE INDEX agent_turn_provider_bindings_session
          ON agent_turn_provider_bindings(agent_session_uid, turn_uid);
        PRAGMA user_version = 16;
      `);
    });
    migrateV16.immediate();
    version = 16;
  }
  if (version === 16) {
    const migrateV17 = database.transaction(() => {
      database.exec(`
        CREATE TABLE agent_turn_provider_terminal_receipts (
          turn_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_provider_bindings(turn_uid),
          agent_session_uid TEXT NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          predecessor_execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          harness_ref TEXT NOT NULL,
          provider_ref TEXT NOT NULL,
          provider_session_ref TEXT NOT NULL CHECK(length(provider_session_ref) > 0),
          provider_turn_ref TEXT NOT NULL CHECK(length(provider_turn_ref) > 0),
          provider_turn_binding_sha256 BLOB NOT NULL
            CHECK(length(provider_turn_binding_sha256) = 32),
          terminal_source INTEGER NOT NULL CHECK(terminal_source IN (1, 2)),
          terminal_outcome INTEGER NOT NULL CHECK(terminal_outcome IN (1, 2, 3)),
          session_disposition INTEGER NOT NULL CHECK(session_disposition IN (1, 2)),
          validator_ref TEXT NOT NULL CHECK(length(validator_ref) > 0),
          evidence_schema_sha256 BLOB NOT NULL CHECK(length(evidence_schema_sha256) = 32),
          evidence_sha256 BLOB NOT NULL CHECK(length(evidence_sha256) = 32),
          evidence BLOB NOT NULL CHECK(length(evidence) > 0 AND length(evidence) <= 65536),
          observed_at BLOB NOT NULL CHECK(length(observed_at) > 0),
          recorded_at BLOB NOT NULL CHECK(length(recorded_at) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          receipt_sha256 BLOB UNIQUE NOT NULL CHECK(length(receipt_sha256) = 32),
          receipt BLOB NOT NULL CHECK(length(receipt) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0)
        ) STRICT;
        CREATE INDEX agent_turn_provider_terminal_receipts_predecessor
          ON agent_turn_provider_terminal_receipts(predecessor_execution_lease_uid, turn_uid);
        PRAGMA user_version = 17;
      `);
    });
    migrateV17.immediate();
    version = 17;
  }
  if (version === 17) {
    const migrateV18 = database.transaction(() => {
      database.exec(`
        CREATE TABLE native_worker_absence_receipts (
          successor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          predecessor_execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(length(worker_generation) = 8 AND worker_generation != zeroblob(8)),
          native_proof BLOB NOT NULL CHECK(length(native_proof) = 8),
          native_proof_sha256 BLOB NOT NULL CHECK(length(native_proof_sha256) = 32),
          observed_at BLOB NOT NULL CHECK(length(observed_at) > 0),
          recorded_at BLOB NOT NULL CHECK(length(recorded_at) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          receipt_sha256 BLOB UNIQUE NOT NULL CHECK(length(receipt_sha256) = 32),
          receipt BLOB NOT NULL CHECK(length(receipt) > 0),
          UNIQUE(predecessor_execution_lease_uid, worker_generation, successor_execution_lease_uid)
        ) STRICT;
        CREATE INDEX native_worker_absence_receipts_predecessor
          ON native_worker_absence_receipts(
            predecessor_execution_lease_uid, worker_generation
          );
        PRAGMA user_version = 18;
      `);
    });
    migrateV18.immediate();
    version = 18;
  }
  if (version === 18) {
    const migrateV19 = database.transaction(() => {
      database.exec(`
        CREATE TABLE recovery_successor_cleanup_proofs (
          successor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES native_worker_absence_receipts(successor_execution_lease_uid),
          provider_turn_uid TEXT NOT NULL
            REFERENCES agent_turn_provider_terminal_receipts(turn_uid),
          predecessor_execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(length(worker_generation) = 8 AND worker_generation != zeroblob(8)),
          native_absence_receipt_sha256 BLOB NOT NULL
            CHECK(length(native_absence_receipt_sha256) = 32),
          provider_terminal_receipt_sha256 BLOB NOT NULL
            CHECK(length(provider_terminal_receipt_sha256) = 32),
          provider_turn_binding_sha256 BLOB NOT NULL
            CHECK(length(provider_turn_binding_sha256) = 32),
          harness_ref TEXT NOT NULL CHECK(length(harness_ref) > 0),
          provider_ref TEXT NOT NULL CHECK(length(provider_ref) > 0),
          provider_session_ref TEXT NOT NULL CHECK(length(provider_session_ref) > 0),
          provider_turn_ref TEXT NOT NULL CHECK(length(provider_turn_ref) > 0),
          terminal_source INTEGER NOT NULL CHECK(terminal_source IN (1, 2)),
          terminal_outcome INTEGER NOT NULL CHECK(terminal_outcome IN (1, 2, 3)),
          session_disposition INTEGER NOT NULL CHECK(session_disposition IN (1, 2)),
          assembled_at BLOB NOT NULL CHECK(length(assembled_at) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          proof_sha256 BLOB UNIQUE NOT NULL CHECK(length(proof_sha256) = 32),
          proof BLOB NOT NULL CHECK(length(proof) > 0),
          UNIQUE(predecessor_execution_lease_uid, worker_generation, provider_turn_uid)
        ) STRICT;
        CREATE INDEX recovery_successor_cleanup_proofs_predecessor
          ON recovery_successor_cleanup_proofs(
            predecessor_execution_lease_uid, worker_generation
          );
        PRAGMA user_version = 19;
      `);
    });
    migrateV19.immediate();
    version = 19;
  }
  if (version === 19) {
    const migrateV20 = database.transaction(() => {
      database.exec(`
        CREATE TABLE recovery_successor_cancellations (
          successor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES recovery_successor_cleanup_proofs(successor_execution_lease_uid),
          cleanup_proof_sha256 BLOB NOT NULL CHECK(length(cleanup_proof_sha256) = 32),
          requesting_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(length(reason_ref) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0)
        ) STRICT;
        CREATE INDEX recovery_successor_cancellations_actor
          ON recovery_successor_cancellations(
            requesting_participant_uid, successor_execution_lease_uid
          );
        PRAGMA user_version = 20;
      `);
    });
    migrateV20.immediate();
    version = 20;
  }
  if (version === 20) {
    const hasColumn = (table: string, column: string): boolean =>
      database.query(
        `SELECT 1 AS present FROM pragma_table_info(?) WHERE name = ?`,
      ).get(table, column) !== null;
    const migrateV21 = database.transaction(() => {
      if (!hasColumn("agent_session_provider_bindings", "provider_session_persistence")) {
        database.exec(`
          ALTER TABLE agent_session_provider_bindings
            ADD COLUMN provider_session_persistence INTEGER NOT NULL DEFAULT 0
              CHECK(provider_session_persistence IN (0, 1, 2));
        `);
      }
      if (!hasColumn("agent_session_provider_bindings", "provider_state_ref")) {
        database.exec(`
          ALTER TABLE agent_session_provider_bindings
            ADD COLUMN provider_state_ref TEXT;
        `);
      }
      if (!hasColumn("agent_turn_provider_bindings", "provider_session_persistence")) {
        database.exec(`
          ALTER TABLE agent_turn_provider_bindings
            ADD COLUMN provider_session_persistence INTEGER NOT NULL DEFAULT 0
              CHECK(provider_session_persistence IN (0, 1, 2));
        `);
      }
      if (!hasColumn("agent_turn_provider_bindings", "provider_state_ref")) {
        database.exec(`
          ALTER TABLE agent_turn_provider_bindings
            ADD COLUMN provider_state_ref TEXT;
        `);
      }
      database.exec("PRAGMA user_version = 21;");
    });
    migrateV21.immediate();
    version = 21;
  }
  if (version === 21) {
    const migrateV22 = database.transaction(() => {
      database.exec(`
        ALTER TABLE recovery_successor_cancellations
          ADD COLUMN pending_worker_generation BLOB
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              pending_worker_generation IS NULL OR
              (length(pending_worker_generation) = 8 AND
               pending_worker_generation != zeroblob(8))
            );
        ALTER TABLE recovery_successor_cancellations
          ADD COLUMN teardown_native_proof BLOB
            CHECK(
              teardown_native_proof IS NULL OR
              length(teardown_native_proof) = 40
            );
        ALTER TABLE recovery_successor_cancellations
          ADD COLUMN teardown_observed_at BLOB
            CHECK(
              teardown_observed_at IS NULL OR
              length(teardown_observed_at) > 0
            );
        ALTER TABLE recovery_successor_cancellations
          ADD COLUMN teardown_confirmed_at BLOB
            CHECK(
              teardown_confirmed_at IS NULL OR
              length(teardown_confirmed_at) > 0
            );
        ALTER TABLE recovery_successor_cancellations
          ADD COLUMN teardown_receipt_sha256 BLOB
            CHECK(
              teardown_receipt_sha256 IS NULL OR
              length(teardown_receipt_sha256) = 32
            );
        CREATE INDEX recovery_successor_cancellations_pending_generation
          ON recovery_successor_cancellations(
            pending_worker_generation, successor_execution_lease_uid
          );
        PRAGMA user_version = 22;
      `);
    });
    migrateV22.immediate();
    version = 22;
  }
  if (version === 22) {
    const migrateV23 = database.transaction(() => {
      database.exec(`
        DROP INDEX recovery_successor_cancellations_actor;
        DROP INDEX recovery_successor_cancellations_pending_generation;
        ALTER TABLE recovery_successor_cancellations
          RENAME TO recovery_successor_cancellations_v22;
        CREATE TABLE recovery_successor_cancellations (
          successor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES recovery_successor_cleanup_proofs(successor_execution_lease_uid),
          cleanup_proof_sha256 BLOB NOT NULL CHECK(length(cleanup_proof_sha256) = 32),
          requesting_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(length(reason_ref) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0),
          pending_worker_generation BLOB
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              pending_worker_generation IS NULL OR
              (length(pending_worker_generation) = 8 AND
               pending_worker_generation != zeroblob(8))
            ),
          teardown_native_proof BLOB
            CHECK(
              teardown_native_proof IS NULL OR
              length(teardown_native_proof) = 40
            ),
          teardown_observed_at BLOB
            CHECK(
              teardown_observed_at IS NULL OR
              length(teardown_observed_at) > 0
            ),
          teardown_confirmed_at BLOB
            CHECK(
              teardown_confirmed_at IS NULL OR
              length(teardown_confirmed_at) > 0
            ),
          teardown_receipt_sha256 BLOB
            CHECK(
              teardown_receipt_sha256 IS NULL OR
              length(teardown_receipt_sha256) = 32
            )
        ) STRICT;
        INSERT INTO recovery_successor_cancellations(
          successor_execution_lease_uid, cleanup_proof_sha256,
          requesting_participant_uid, state, reason_ref, idempotency_key,
          request_sha256, request, committed_space_ledger_seq, finalized_at,
          pending_worker_generation
        )
        SELECT successor_execution_lease_uid, cleanup_proof_sha256,
               requesting_participant_uid, state, reason_ref, idempotency_key,
               request_sha256, request, committed_space_ledger_seq, finalized_at,
               pending_worker_generation
        FROM recovery_successor_cancellations_v22;
        DROP TABLE recovery_successor_cancellations_v22;
        CREATE INDEX recovery_successor_cancellations_actor
          ON recovery_successor_cancellations(
            requesting_participant_uid, successor_execution_lease_uid
          );
        CREATE INDEX recovery_successor_cancellations_pending_generation
          ON recovery_successor_cancellations(
            pending_worker_generation, successor_execution_lease_uid
          );
        PRAGMA user_version = 23;
      `);
    });
    migrateV23.immediate();
    version = 23;
  }
  if (version === 23) {
    const migrateV24 = database.transaction(() => {
      database.exec(`
        CREATE TABLE usage_attribution_revisions (
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          revision_count INTEGER NOT NULL
            CHECK(revision_count > 0 AND revision_count <= 4294967295),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          message BLOB NOT NULL CHECK(length(message) > 0),
          occurred_at BLOB NOT NULL CHECK(length(occurred_at) > 0),
          accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
          PRIMARY KEY(turn_uid, revision_count)
        ) STRICT;
        CREATE INDEX usage_attribution_revisions_lease
          ON usage_attribution_revisions(execution_lease_uid, turn_uid, revision_count);
        CREATE TABLE execution_lease_usage_state (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          cumulative_usage BLOB NOT NULL CHECK(length(cumulative_usage) > 0),
          last_revision_count INTEGER NOT NULL
            CHECK(last_revision_count > 0 AND last_revision_count <= 4294967295)
        ) STRICT;
        CREATE TABLE execution_lease_usage_reports (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
          PRIMARY KEY(execution_lease_uid, idempotency_key)
        ) STRICT;
        PRAGMA user_version = 24;
      `);
    });
    migrateV24.immediate();
    version = 24;
  }
  if (version === 24) {
    const migrateV25 = database.transaction(() => {
      database.exec(`
        ALTER TABLE execution_lease_usage_reports
          RENAME TO execution_lease_usage_reports_v24;
        CREATE TABLE execution_lease_usage_reports (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
          settlement_after_revocation INTEGER NOT NULL
            CHECK(settlement_after_revocation IN (0, 1)),
          worker_generation BLOB,
          interruption_sha256 BLOB,
          PRIMARY KEY(execution_lease_uid, idempotency_key),
          CHECK(
            (settlement_after_revocation = 0 AND worker_generation IS NULL
              AND interruption_sha256 IS NULL)
            OR
            (settlement_after_revocation = 1
              AND length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
              AND length(interruption_sha256) = 32)
          )
        ) STRICT;
        INSERT INTO execution_lease_usage_reports(
          execution_lease_uid, idempotency_key, request_sha256, request,
          response, accounted_at, settlement_after_revocation,
          worker_generation, interruption_sha256
        )
        SELECT execution_lease_uid, idempotency_key, request_sha256, request,
               response, accounted_at, 0, NULL, NULL
        FROM execution_lease_usage_reports_v24;
        DROP TABLE execution_lease_usage_reports_v24;
        CREATE UNIQUE INDEX execution_lease_usage_reports_one_settlement
          ON execution_lease_usage_reports(execution_lease_uid)
          WHERE settlement_after_revocation = 1;
        PRAGMA user_version = 25;
      `);
    });
    migrateV25.immediate();
    version = 25;
  }
  if (version === 25) {
    const migrateV26 = database.transaction(() => {
      database.exec(`
        DROP TABLE IF EXISTS usage_accounting_entries;
        DROP TABLE IF EXISTS usage_accounting_state;
        CREATE TABLE usage_accounting_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
        ) STRICT;
        INSERT INTO usage_accounting_state(singleton, last_seq)
          VALUES (1, zeroblob(8));
        CREATE TABLE usage_accounting_entries (
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          accounting_seq BLOB UNIQUE NOT NULL CHECK(length(accounting_seq) = 8),
          execution_lease_uid TEXT
            REFERENCES execution_leases(execution_lease_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          dispatch_uid TEXT REFERENCES dispatches(dispatch_uid),
          autonomy_session_uid TEXT,
          provider_ref TEXT,
          model_ref TEXT,
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL
            CHECK(occurred_nanos >= 0 AND occurred_nanos <= 999999999),
          terminal INTEGER NOT NULL CHECK(terminal IN (0, 1)),
          token_source INTEGER NOT NULL CHECK(token_source IN (1, 2, 3)),
          prompt_token_delta BLOB NOT NULL CHECK(length(prompt_token_delta) = 8),
          completion_token_delta BLOB NOT NULL
            CHECK(length(completion_token_delta) = 8),
          cached_prompt_token_delta BLOB NOT NULL
            CHECK(length(cached_prompt_token_delta) = 8),
          cost_currency_ref TEXT,
          cost_delta_micros BLOB,
          cost_source INTEGER,
          pricing_basis_sha256 BLOB,
          PRIMARY KEY(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count)
        ) STRICT;
        CREATE INDEX usage_accounting_entries_order
          ON usage_accounting_entries(
            occurred_seconds, occurred_nanos, turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_space
          ON usage_accounting_entries(
            space_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_participant
          ON usage_accounting_entries(
            participant_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_dispatch
          ON usage_accounting_entries(
            dispatch_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_autonomy
          ON usage_accounting_entries(
            autonomy_session_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_provider_model
          ON usage_accounting_entries(
            provider_ref, model_ref, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
      `);
      const revisions = database.query(
        `SELECT message FROM usage_attribution_revisions ORDER BY rowid`,
      ).all() as { message: SQLiteBlob }[];
      for (const { message } of revisions) {
        insertUsageAccountingEntryInsideTransaction(database, 
          decodeStoredCanonical(
            UsageAttributionRevisionSchema,
            message,
            "stored UsageAttributionRevision is invalid during v26 migration",
          ),
          false,
        );
      }
      database.exec("PRAGMA user_version = 26;");
    });
    migrateV26.immediate();
    version = 26;
  }
  if (version === 26) {
    const migrateV27 = database.transaction(() => {
      const executionLeaseColumns = new Set(
        (database.query("PRAGMA table_info(execution_leases)").all() as
          Array<{ name: string }>).map(({ name }) => name),
      );
      if (!executionLeaseColumns.has("pricing_resolved")) {
        database.exec(`
          ALTER TABLE execution_leases
            ADD COLUMN pricing_resolved INTEGER NOT NULL DEFAULT 0
              CHECK(pricing_resolved IN (0, 1));
        `);
      }
      if (!executionLeaseColumns.has("pricing_basis_sha256")) {
        database.exec(`
          ALTER TABLE execution_leases
            ADD COLUMN pricing_basis_sha256 BLOB
              CHECK(
                pricing_basis_sha256 IS NULL OR
                length(pricing_basis_sha256) = 32
              );
        `);
      }
      const accountingColumns = new Set(
        (database.query(
          "PRAGMA table_info(usage_accounting_entries)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      if (!accountingColumns.has("cost_currency_ref")) {
        database.exec(
          "ALTER TABLE usage_accounting_entries ADD COLUMN cost_currency_ref TEXT;",
        );
      }
      if (!accountingColumns.has("cost_delta_micros")) {
        database.exec(
          "ALTER TABLE usage_accounting_entries ADD COLUMN cost_delta_micros BLOB;",
        );
      }
      if (!accountingColumns.has("cost_source")) {
        database.exec(
          "ALTER TABLE usage_accounting_entries ADD COLUMN cost_source INTEGER;",
        );
      }
      if (!accountingColumns.has("pricing_basis_sha256")) {
        database.exec(
          "ALTER TABLE usage_accounting_entries ADD COLUMN pricing_basis_sha256 BLOB;",
        );
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS execution_lease_pricing_bindings (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          harness_ref TEXT NOT NULL CHECK(length(harness_ref) > 0),
          provider_ref TEXT NOT NULL CHECK(length(provider_ref) > 0),
          model_ref TEXT NOT NULL CHECK(length(model_ref) > 0),
          currency_ref TEXT NOT NULL CHECK(length(currency_ref) = 3),
          valid_from BLOB NOT NULL CHECK(length(valid_from) > 0),
          valid_before BLOB NOT NULL CHECK(length(valid_before) > 0),
          uncached_prompt_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(uncached_prompt_micros_per_million_tokens) = 8),
          cached_prompt_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(cached_prompt_micros_per_million_tokens) = 8),
          completion_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(completion_micros_per_million_tokens) = 8),
          policy_ref TEXT NOT NULL CHECK(length(policy_ref) > 0),
          policy_revision_sha256 BLOB NOT NULL
            CHECK(length(policy_revision_sha256) = 32),
          pricing_basis BLOB NOT NULL CHECK(length(pricing_basis) > 0),
          pricing_basis_sha256 BLOB NOT NULL
            CHECK(length(pricing_basis_sha256) = 32),
          bound_at BLOB NOT NULL CHECK(length(bound_at) > 0),
          UNIQUE(execution_lease_uid, pricing_basis_sha256)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS execution_lease_pricing_bindings_basis
          ON execution_lease_pricing_bindings(
            pricing_basis_sha256, execution_lease_uid
          );

        DROP INDEX IF EXISTS usage_accounting_entries_order;
        DROP INDEX IF EXISTS usage_accounting_entries_space;
        DROP INDEX IF EXISTS usage_accounting_entries_participant;
        DROP INDEX IF EXISTS usage_accounting_entries_dispatch;
        DROP INDEX IF EXISTS usage_accounting_entries_autonomy;
        DROP INDEX IF EXISTS usage_accounting_entries_provider_model;
        DROP INDEX IF EXISTS usage_accounting_entries_cost;
        ALTER TABLE usage_accounting_entries
          RENAME TO usage_accounting_entries_v26;
        CREATE TABLE usage_accounting_entries (
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          accounting_seq BLOB UNIQUE NOT NULL CHECK(length(accounting_seq) = 8),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          dispatch_uid TEXT REFERENCES dispatches(dispatch_uid),
          autonomy_session_uid TEXT,
          provider_ref TEXT,
          model_ref TEXT,
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL
            CHECK(occurred_nanos >= 0 AND occurred_nanos <= 999999999),
          terminal INTEGER NOT NULL CHECK(terminal IN (0, 1)),
          token_source INTEGER NOT NULL CHECK(token_source IN (1, 2, 3)),
          prompt_token_delta BLOB NOT NULL CHECK(length(prompt_token_delta) = 8),
          completion_token_delta BLOB NOT NULL
            CHECK(length(completion_token_delta) = 8),
          cached_prompt_token_delta BLOB NOT NULL
            CHECK(length(cached_prompt_token_delta) = 8),
          cost_currency_ref TEXT,
          cost_delta_micros BLOB,
          cost_source INTEGER,
          pricing_basis_sha256 BLOB,
          PRIMARY KEY(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          FOREIGN KEY(execution_lease_uid, pricing_basis_sha256)
            REFERENCES execution_lease_pricing_bindings(
              execution_lease_uid, pricing_basis_sha256
            ),
          CHECK(
            (cost_currency_ref IS NULL AND cost_delta_micros IS NULL
              AND cost_source IS NULL AND pricing_basis_sha256 IS NULL)
            OR
            (cost_currency_ref IS NOT NULL AND cost_delta_micros IS NOT NULL
              AND cost_source IS NOT NULL AND pricing_basis_sha256 IS NOT NULL
              AND length(cost_currency_ref) > 0
              AND length(cost_delta_micros) = 8
              AND cost_source IN (1, 2, 3)
              AND length(pricing_basis_sha256) = 32)
          )
        ) STRICT;
        INSERT INTO usage_accounting_entries(
          turn_uid, revision_count, accounting_seq, execution_lease_uid,
          space_uid, thread_uid, participant_uid, dispatch_uid,
          autonomy_session_uid, provider_ref, model_ref, occurred_seconds,
          occurred_nanos, terminal, token_source, prompt_token_delta,
          completion_token_delta, cached_prompt_token_delta,
          cost_currency_ref, cost_delta_micros, cost_source,
          pricing_basis_sha256
        )
        SELECT turn_uid, revision_count, accounting_seq, execution_lease_uid,
               space_uid, thread_uid, participant_uid, dispatch_uid,
               autonomy_session_uid, provider_ref, model_ref,
               occurred_seconds, occurred_nanos, terminal, token_source,
               prompt_token_delta, completion_token_delta,
               cached_prompt_token_delta, cost_currency_ref,
               cost_delta_micros, cost_source, pricing_basis_sha256
        FROM usage_accounting_entries_v26;
        DROP TABLE usage_accounting_entries_v26;
        CREATE INDEX usage_accounting_entries_order
          ON usage_accounting_entries(
            occurred_seconds, occurred_nanos, turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_space
          ON usage_accounting_entries(
            space_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_participant
          ON usage_accounting_entries(
            participant_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_dispatch
          ON usage_accounting_entries(
            dispatch_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_autonomy
          ON usage_accounting_entries(
            autonomy_session_uid, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_provider_model
          ON usage_accounting_entries(
            provider_ref, model_ref, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          );
        CREATE INDEX usage_accounting_entries_cost
          ON usage_accounting_entries(
            cost_currency_ref, occurred_seconds, occurred_nanos,
            turn_uid, revision_count
          ) WHERE cost_currency_ref IS NOT NULL;
        PRAGMA user_version = 27;
      `);
    });
    migrateV27.immediate();
    version = 27;
  }
  if (version === 27) {
    const migrateV28 = database.transaction(() => {
      const hasFutureMarker = database.query(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name = 'budget_accounting_state'`,
      ).get() !== null;
      const marker = hasFutureMarker
        ? database.query(
          `SELECT schema_sha256 FROM budget_accounting_state
           WHERE singleton = 1`,
        ).get() as { schema_sha256: SQLiteBlob } | null
        : null;
      if (marker !== null) {
        const requiredTables = [
          "budgets",
          "budget_revisions",
          "budget_request_journal",
          "budget_windows",
          "budget_reservations",
          "dispatch_target_admission_plans",
          "execution_lease_budget_bindings",
          "budget_charge_entries",
          "budget_threshold_markers",
        ];
        if (
          !bytesEqual(marker.schema_sha256, BUDGET_SCHEMA_V28_SHA256) ||
          requiredTables.some((table) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = 'table' AND name = ?`,
            ).get(table) === null
          ) ||
          (database.query("PRAGMA foreign_key_check").all() as unknown[])
              .length !== 0
        ) {
          throw new DurableLedgerInvariantError(
            "schema v27 contains an invalid future Budget schema",
          );
        }
        database.exec("PRAGMA user_version = 28;");
        return;
      }
      database.exec(`
        CREATE TABLE budget_accounting_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          last_change_seq BLOB NOT NULL CHECK(length(last_change_seq) = 8),
          last_sweep_at BLOB,
          schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32)
        ) STRICT;
        INSERT INTO budget_accounting_state(
          singleton, last_change_seq, schema_sha256
        ) VALUES (1, zeroblob(8), X'${
          Buffer.from(BUDGET_SCHEMA_V28_SHA256).toString("hex")
        }');

        CREATE TABLE budgets (
          budget_uid TEXT PRIMARY KEY NOT NULL,
          message BLOB NOT NULL CHECK(length(message) > 0),
          container_kind INTEGER NOT NULL CHECK(container_kind IN (1, 2)),
          host_wide INTEGER CHECK(host_wide IS NULL OR host_wide = 1),
          space_uid TEXT REFERENCES spaces(space_uid),
          participant_uid TEXT,
          autonomy_session_uid TEXT,
          provider_ref TEXT,
          model_ref TEXT,
          window_kind INTEGER NOT NULL CHECK(window_kind BETWEEN 1 AND 6),
          fixed_starts_at BLOB,
          fixed_ends_at BLOB,
          rolling_window_ms BLOB,
          maximum_token_count BLOB,
          cost_currency_ref TEXT,
          maximum_cost_micros BLOB,
          state INTEGER NOT NULL CHECK(state IN (1, 2)),
          revision_count INTEGER NOT NULL
            CHECK(revision_count > 0 AND revision_count <= 4294967295),
          created_seconds INTEGER NOT NULL,
          created_nanos INTEGER NOT NULL
            CHECK(created_nanos BETWEEN 0 AND 999999999),
          updated_seconds INTEGER NOT NULL,
          updated_nanos INTEGER NOT NULL
            CHECK(updated_nanos BETWEEN 0 AND 999999999),
          archived_seconds INTEGER,
          archived_nanos INTEGER,
          created_by_principal_uid TEXT NOT NULL,
          updated_by_principal_uid TEXT NOT NULL,
          CHECK(
            (container_kind = 1 AND host_wide = 1 AND space_uid IS NULL)
            OR
            (container_kind = 2 AND host_wide IS NULL AND space_uid IS NOT NULL)
          ),
          CHECK(model_ref IS NULL OR provider_ref IS NOT NULL),
          CHECK(
            (window_kind = 2 AND fixed_starts_at IS NOT NULL
              AND fixed_ends_at IS NOT NULL AND rolling_window_ms IS NULL)
            OR
            (window_kind = 3 AND fixed_starts_at IS NULL
              AND fixed_ends_at IS NULL AND length(rolling_window_ms) = 8
              AND rolling_window_ms != zeroblob(8))
            OR
            (window_kind IN (1, 4, 5, 6) AND fixed_starts_at IS NULL
              AND fixed_ends_at IS NULL AND rolling_window_ms IS NULL)
          ),
          CHECK(
            maximum_token_count IS NULL OR
            (length(maximum_token_count) = 8
              AND maximum_token_count != zeroblob(8))
          ),
          CHECK(
            (cost_currency_ref IS NULL AND maximum_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(maximum_cost_micros) = 8
              AND maximum_cost_micros != zeroblob(8))
          ),
          CHECK(maximum_token_count IS NOT NULL OR maximum_cost_micros IS NOT NULL),
          CHECK(
            (state = 1 AND archived_seconds IS NULL AND archived_nanos IS NULL)
            OR
            (state = 2 AND archived_seconds IS NOT NULL
              AND archived_nanos BETWEEN 0 AND 999999999)
          )
        ) STRICT;
        CREATE INDEX budgets_space_state
          ON budgets(space_uid, state, created_seconds, created_nanos, budget_uid);
        CREATE INDEX budgets_host_state
          ON budgets(container_kind, state, created_seconds, created_nanos, budget_uid);

        CREATE TABLE budget_revisions (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          revision_count INTEGER NOT NULL
            CHECK(revision_count > 0 AND revision_count <= 4294967295),
          change_seq BLOB UNIQUE NOT NULL CHECK(length(change_seq) = 8),
          message BLOB NOT NULL CHECK(length(message) > 0),
          PRIMARY KEY(budget_uid, revision_count)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_request_journal (
          principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response_type TEXT NOT NULL CHECK(length(response_type) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          budget_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          PRIMARY KEY(principal_uid, method, idempotency_key),
          FOREIGN KEY(budget_uid, revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(change_seq) REFERENCES budget_revisions(change_seq)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_windows (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 6),
          starts_at BLOB,
          ends_at BLOB,
          spent_token_count BLOB NOT NULL CHECK(length(spent_token_count) = 8),
          reserved_token_count BLOB NOT NULL CHECK(length(reserved_token_count) = 8),
          cost_currency_ref TEXT,
          spent_cost_micros BLOB,
          reserved_cost_micros BLOB,
          updated_change_seq BLOB NOT NULL CHECK(length(updated_change_seq) = 8),
          PRIMARY KEY(budget_uid, window_key),
          CHECK(
            (cost_currency_ref IS NULL AND spent_cost_micros IS NULL
              AND reserved_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(spent_cost_micros) = 8
              AND length(reserved_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_reservations (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
          total_token_count BLOB,
          remaining_token_count BLOB,
          cost_currency_ref TEXT,
          total_cost_micros BLOB,
          remaining_cost_micros BLOB,
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          released_at BLOB,
          PRIMARY KEY(budget_uid, turn_uid),
          UNIQUE(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          ),
          FOREIGN KEY(budget_uid, budget_revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(budget_uid, window_key)
            REFERENCES budget_windows(budget_uid, window_key),
          CHECK(
            (total_token_count IS NULL AND remaining_token_count IS NULL)
            OR
            (length(total_token_count) = 8
              AND length(remaining_token_count) = 8)
          ),
          CHECK(
            (cost_currency_ref IS NULL AND total_cost_micros IS NULL
              AND remaining_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(total_cost_micros) = 8
              AND length(remaining_cost_micros) = 8)
          ),
          CHECK(total_token_count IS NOT NULL OR total_cost_micros IS NOT NULL)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_reservations_dispatch
          ON budget_reservations(dispatch_uid, turn_uid, budget_uid);

        CREATE TABLE dispatch_target_admission_plans (
          turn_uid TEXT PRIMARY KEY NOT NULL REFERENCES turns(turn_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          policy_revision_sha256 BLOB NOT NULL
            CHECK(length(policy_revision_sha256) = 32),
          harness_ref TEXT NOT NULL CHECK(length(harness_ref) > 0),
          provider_ref TEXT NOT NULL CHECK(length(provider_ref) > 0),
          model_ref TEXT NOT NULL CHECK(length(model_ref) > 0),
          reservation_caps BLOB NOT NULL CHECK(length(reservation_caps) > 0),
          reservation_set_sha256 BLOB NOT NULL
            CHECK(length(reservation_set_sha256) = 32),
          pricing_basis_sha256 BLOB,
          valid_before BLOB,
          admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
          plan_sha256 BLOB NOT NULL CHECK(length(plan_sha256) = 32),
          UNIQUE(dispatch_uid, turn_uid),
          CHECK(
            (pricing_basis_sha256 IS NULL AND valid_before IS NULL)
            OR
            (length(pricing_basis_sha256) = 32 AND valid_before IS NOT NULL)
          )
        ) STRICT;

        CREATE TABLE execution_lease_budget_bindings (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          PRIMARY KEY(execution_lease_uid, budget_uid),
          UNIQUE(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ),
          FOREIGN KEY(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          ) REFERENCES budget_reservations(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_charge_entries (
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          execution_lease_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL
            CHECK(occurred_nanos BETWEEN 0 AND 999999999),
          token_delta BLOB NOT NULL CHECK(length(token_delta) = 8),
          cost_currency_ref TEXT,
          cost_delta_micros BLOB,
          PRIMARY KEY(budget_uid, turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_accounting_entries(turn_uid, revision_count),
          FOREIGN KEY(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ) REFERENCES execution_lease_budget_bindings(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ),
          CHECK(
            (cost_currency_ref IS NULL AND cost_delta_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(cost_delta_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_charge_entries_window
          ON budget_charge_entries(
            budget_uid, occurred_seconds, occurred_nanos, turn_uid,
            revision_count
          );

        CREATE TABLE budget_threshold_markers (
          budget_uid TEXT NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          threshold_percent INTEGER NOT NULL
            CHECK(threshold_percent BETWEEN 1 AND 99),
          first_turn_uid TEXT NOT NULL,
          first_revision_count INTEGER NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          ledger_seq BLOB NOT NULL CHECK(length(ledger_seq) = 8),
          spent_cost_micros BLOB,
          limit_cost_micros BLOB,
          values_redacted INTEGER NOT NULL
            CHECK(values_redacted IN (0, 1)),
          PRIMARY KEY(budget_uid, window_key, threshold_percent),
          FOREIGN KEY(budget_uid, window_key)
            REFERENCES budget_windows(budget_uid, window_key),
          FOREIGN KEY(budget_uid, first_turn_uid, first_revision_count)
            REFERENCES budget_charge_entries(
              budget_uid, turn_uid, revision_count
            ),
          FOREIGN KEY(space_uid, ledger_seq)
            REFERENCES space_ledger(space_uid, seq),
          CHECK(
            (values_redacted = 1 AND spent_cost_micros IS NULL
              AND limit_cost_micros IS NULL)
            OR
            (values_redacted = 0 AND length(spent_cost_micros) = 8
              AND length(limit_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;

        PRAGMA user_version = 28;
      `);
    });
    migrateV28.immediate();
    version = 28;
  }
  if (version === 28) {
    const migrateV29 = database.transaction(() => {
      const hasFutureMarker = database.query(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table'
           AND name = 'dispatch_aggregate_accounting_state'`,
      ).get() !== null;
      const marker = hasFutureMarker
        ? database.query(
          `SELECT schema_sha256
           FROM dispatch_aggregate_accounting_state
           WHERE singleton = 1`,
        ).get() as { schema_sha256: SQLiteBlob } | null
        : null;
      if (marker !== null) {
        const required = [
          "dispatch_aggregate_reservations",
          "dispatch_target_aggregate_plan_bindings",
          "dispatch_target_aggregate_allocations",
          "execution_lease_aggregate_bindings",
          "dispatch_aggregate_charge_entries",
        ];
        if (
          !bytesEqual(
            marker.schema_sha256,
            DISPATCH_AGGREGATE_SCHEMA_V29_SHA256,
          ) ||
          required.some((table) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = 'table' AND name = ?`,
            ).get(table) === null
          ) ||
          database.query(
            `SELECT 1 FROM sqlite_master
             WHERE type = 'index'
               AND name = 'dispatch_target_admission_plan_digest'`,
          ).get() === null ||
          (database.query("PRAGMA foreign_key_check").all() as unknown[])
              .length !== 0
        ) {
          throw new DurableLedgerInvariantError(
            "schema v28 contains an invalid future aggregate-cap schema",
          );
        }
        database.exec("PRAGMA user_version = 29;");
        return;
      }
      database.exec(`
        CREATE TABLE dispatch_aggregate_accounting_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          last_sweep_at BLOB,
          schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32)
        ) STRICT;
        INSERT INTO dispatch_aggregate_accounting_state(
          singleton, schema_sha256
        ) VALUES (1, X'${
          Buffer.from(DISPATCH_AGGREGATE_SCHEMA_V29_SHA256).toString("hex")
        }');

        CREATE UNIQUE INDEX dispatch_target_admission_plan_digest
          ON dispatch_target_admission_plans(
            dispatch_uid, turn_uid, plan_sha256
          );

        CREATE TABLE dispatch_aggregate_reservations (
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          cost_currency_ref TEXT,
          maximum_amount BLOB NOT NULL
            CHECK(length(maximum_amount) = 8 AND maximum_amount != zeroblob(8)),
          spent_amount BLOB NOT NULL CHECK(length(spent_amount) = 8),
          reserved_amount BLOB NOT NULL CHECK(length(reserved_amount) = 8),
          admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
          policy_revision_sha256 BLOB NOT NULL
            CHECK(length(policy_revision_sha256) = 32),
          requested_caps_sha256 BLOB NOT NULL
            CHECK(length(requested_caps_sha256) = 32),
          reservation_sha256 BLOB NOT NULL
            CHECK(length(reservation_sha256) = 32),
          PRIMARY KEY(dispatch_uid, limit_kind),
          UNIQUE(dispatch_uid, limit_kind, reservation_sha256),
          CHECK(
            (limit_kind = 1 AND cost_currency_ref IS NULL)
            OR
            (limit_kind = 2 AND length(cost_currency_ref) = 3)
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE dispatch_target_aggregate_plan_bindings (
          turn_uid TEXT PRIMARY KEY NOT NULL REFERENCES turns(turn_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          target_plan_sha256 BLOB NOT NULL
            CHECK(length(target_plan_sha256) = 32),
          allocation_set_sha256 BLOB NOT NULL
            CHECK(length(allocation_set_sha256) = 32),
          admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
          binding_sha256 BLOB NOT NULL CHECK(length(binding_sha256) = 32),
          UNIQUE(dispatch_uid, turn_uid),
          UNIQUE(dispatch_uid, turn_uid, binding_sha256),
          FOREIGN KEY(dispatch_uid, turn_uid, target_plan_sha256)
            REFERENCES dispatch_target_admission_plans(
              dispatch_uid, turn_uid, plan_sha256
            )
        ) STRICT;

        CREATE TABLE dispatch_target_aggregate_allocations (
          dispatch_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          cost_currency_ref TEXT,
          aggregate_reservation_sha256 BLOB NOT NULL
            CHECK(length(aggregate_reservation_sha256) = 32),
          plan_binding_sha256 BLOB NOT NULL
            CHECK(length(plan_binding_sha256) = 32),
          total_amount BLOB NOT NULL
            CHECK(length(total_amount) = 8 AND total_amount != zeroblob(8)),
          remaining_amount BLOB NOT NULL CHECK(length(remaining_amount) = 8),
          allocation_sha256 BLOB NOT NULL
            CHECK(length(allocation_sha256) = 32),
          released_at BLOB,
          PRIMARY KEY(dispatch_uid, turn_uid, limit_kind),
          UNIQUE(
            dispatch_uid, turn_uid, limit_kind,
            aggregate_reservation_sha256, allocation_sha256
          ),
          FOREIGN KEY(dispatch_uid, limit_kind, aggregate_reservation_sha256)
            REFERENCES dispatch_aggregate_reservations(
              dispatch_uid, limit_kind, reservation_sha256
            ),
          FOREIGN KEY(dispatch_uid, turn_uid, plan_binding_sha256)
            REFERENCES dispatch_target_aggregate_plan_bindings(
              dispatch_uid, turn_uid, binding_sha256
            ),
          CHECK(
            (limit_kind = 1 AND cost_currency_ref IS NULL)
            OR
            (limit_kind = 2 AND length(cost_currency_ref) = 3)
          ),
          CHECK(released_at IS NULL OR remaining_amount = zeroblob(8))
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE execution_lease_aggregate_bindings (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          dispatch_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          aggregate_reservation_sha256 BLOB NOT NULL
            CHECK(length(aggregate_reservation_sha256) = 32),
          allocation_sha256 BLOB NOT NULL
            CHECK(length(allocation_sha256) = 32),
          binding_sha256 BLOB NOT NULL CHECK(length(binding_sha256) = 32),
          PRIMARY KEY(execution_lease_uid, limit_kind),
          UNIQUE(
            execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            binding_sha256
          ),
          FOREIGN KEY(
            dispatch_uid, turn_uid, limit_kind,
            aggregate_reservation_sha256, allocation_sha256
          ) REFERENCES dispatch_target_aggregate_allocations(
            dispatch_uid, turn_uid, limit_kind,
            aggregate_reservation_sha256, allocation_sha256
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE dispatch_aggregate_charge_entries (
          dispatch_uid TEXT NOT NULL,
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          execution_lease_uid TEXT NOT NULL,
          aggregate_reservation_sha256 BLOB NOT NULL
            CHECK(length(aggregate_reservation_sha256) = 32),
          allocation_sha256 BLOB NOT NULL
            CHECK(length(allocation_sha256) = 32),
          lease_binding_sha256 BLOB NOT NULL
            CHECK(length(lease_binding_sha256) = 32),
          amount_delta BLOB NOT NULL CHECK(length(amount_delta) = 8),
          charge_sha256 BLOB NOT NULL CHECK(length(charge_sha256) = 32),
          PRIMARY KEY(
            dispatch_uid, limit_kind, turn_uid, revision_count
          ),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_accounting_entries(turn_uid, revision_count),
          FOREIGN KEY(
            execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            lease_binding_sha256
          ) REFERENCES execution_lease_aggregate_bindings(
            execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            binding_sha256
          )
        ) STRICT, WITHOUT ROWID;

        PRAGMA user_version = 29;
      `);
    });
    migrateV29.immediate();
    version = 29;
  }
  if (version === 29) {
    const migrateV30 = database.transaction(() => {
      const reservationColumns = new Set(
        (database.query(
          "PRAGMA table_info(budget_reservations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const chargeColumns = new Set(
        (database.query(
          "PRAGMA table_info(budget_charge_entries)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const futureColumns = [
        reservationColumns.has("created_change_seq"),
        reservationColumns.has("released_change_seq"),
        chargeColumns.has("change_seq"),
      ];
      const hasRevisionProjection = database.query(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name = 'budget_revision_projection'`,
      ).get() !== null;
      const hasSnapshotMarker = database.query(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name = 'budget_snapshot_schema_state'`,
      ).get() !== null;
      if (futureColumns.some(Boolean) && !futureColumns.every(Boolean)) {
        throw new DurableLedgerInvariantError(
          "schema v29 contains a partial future Budget snapshot schema",
        );
      }
      if (
        !futureColumns.every(Boolean) &&
        (hasRevisionProjection || hasSnapshotMarker)
      ) {
        throw new DurableLedgerInvariantError(
          "schema v29 contains a partial future Budget revision projection",
        );
      }
      if (!futureColumns.every(Boolean)) {
        database.exec(`
          ALTER TABLE budget_reservations
            ADD COLUMN created_change_seq BLOB
              CHECK(created_change_seq IS NULL OR length(created_change_seq) = 8);
          ALTER TABLE budget_reservations
            ADD COLUMN released_change_seq BLOB
              CHECK(released_change_seq IS NULL OR length(released_change_seq) = 8);
          ALTER TABLE budget_charge_entries
            ADD COLUMN change_seq BLOB
              CHECK(change_seq IS NULL OR length(change_seq) = 8);

          UPDATE budget_reservations
          SET created_change_seq = (
            SELECT last_change_seq FROM budget_accounting_state
            WHERE singleton = 1
          ),
          released_change_seq = CASE
            WHEN released_at IS NULL THEN NULL
            ELSE (
              SELECT last_change_seq FROM budget_accounting_state
              WHERE singleton = 1
            )
          END;
          UPDATE budget_charge_entries
          SET change_seq = (
            SELECT last_change_seq FROM budget_accounting_state
            WHERE singleton = 1
          );

          CREATE TABLE budget_snapshot_schema_state (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
            schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32),
            minimum_snapshot_seq BLOB NOT NULL
              CHECK(length(minimum_snapshot_seq) = 8)
          ) STRICT;
          INSERT INTO budget_snapshot_schema_state(
            singleton, schema_sha256, minimum_snapshot_seq
          )
          SELECT 1, X'${
            Buffer.from(BUDGET_SNAPSHOT_SCHEMA_V30_SHA256).toString("hex")
          }', last_change_seq
          FROM budget_accounting_state WHERE singleton = 1;

          CREATE TABLE budget_revision_projection (
            budget_uid TEXT NOT NULL,
            revision_count INTEGER NOT NULL,
            container_kind INTEGER NOT NULL
              CHECK(container_kind IN (1, 2)),
            space_uid TEXT,
            state INTEGER NOT NULL CHECK(state IN (1, 2)),
            created_seconds INTEGER NOT NULL,
            created_nanos INTEGER NOT NULL
              CHECK(created_nanos BETWEEN 0 AND 999999999),
            PRIMARY KEY(budget_uid, revision_count),
            FOREIGN KEY(budget_uid, revision_count)
              REFERENCES budget_revisions(budget_uid, revision_count),
            CHECK(
              (container_kind = 1 AND space_uid IS NULL)
              OR
              (container_kind = 2 AND length(space_uid) > 0)
            )
          ) STRICT, WITHOUT ROWID;
          CREATE INDEX budget_revision_projection_list
            ON budget_revision_projection(
              state, container_kind, space_uid, created_seconds,
              created_nanos, budget_uid, revision_count
            );
          CREATE TRIGGER budget_revision_projection_update
          BEFORE UPDATE ON budget_revision_projection
          BEGIN
            SELECT RAISE(
              ABORT, 'Budget revision projection is immutable'
            );
          END;
          CREATE TRIGGER budget_revision_projection_delete
          BEFORE DELETE ON budget_revision_projection
          BEGIN
            SELECT RAISE(
              ABORT, 'Budget revision projection is immutable'
            );
          END;
          CREATE TRIGGER budget_revision_update
          BEFORE UPDATE ON budget_revisions
          BEGIN
            SELECT RAISE(ABORT, 'Budget revision is immutable');
          END;
          CREATE TRIGGER budget_revision_delete
          BEFORE DELETE ON budget_revisions
          BEGIN
            SELECT RAISE(ABORT, 'Budget revision is immutable');
          END;

          CREATE INDEX budget_reservations_snapshot
            ON budget_reservations(
              budget_uid, window_key, created_change_seq,
              released_change_seq, turn_uid
            );
          CREATE INDEX budget_charge_entries_snapshot
            ON budget_charge_entries(
              budget_uid, window_key, change_seq, turn_uid, revision_count
            );

          CREATE TRIGGER budget_reservation_snapshot_insert
          BEFORE INSERT ON budget_reservations
          WHEN NEW.created_change_seq IS NULL
            OR NEW.released_change_seq IS NOT NULL
            OR NEW.created_change_seq > (
              SELECT last_change_seq FROM budget_accounting_state
              WHERE singleton = 1
            )
          BEGIN
            SELECT RAISE(
              ABORT, 'invalid Budget reservation snapshot sequence'
            );
          END;
          CREATE TRIGGER budget_reservation_snapshot_release
          BEFORE UPDATE OF released_at, released_change_seq
            ON budget_reservations
          WHEN (NEW.released_at IS NULL) !=
              (NEW.released_change_seq IS NULL)
            OR (
              OLD.released_change_seq IS NOT NULL AND
              (
                NEW.released_change_seq IS NULL OR
                NEW.released_change_seq != OLD.released_change_seq OR
                NEW.released_at != OLD.released_at
              )
            )
            OR (
              NEW.released_change_seq IS NOT NULL AND
              (
                NEW.released_change_seq < NEW.created_change_seq OR
                NEW.released_change_seq > (
                  SELECT last_change_seq FROM budget_accounting_state
                  WHERE singleton = 1
                )
              )
            )
          BEGIN
            SELECT RAISE(
              ABORT, 'incomplete Budget reservation release sequence'
            );
          END;
          CREATE TRIGGER budget_reservation_snapshot_sequence_update
          BEFORE UPDATE OF created_change_seq ON budget_reservations
          WHEN NEW.created_change_seq IS NULL
            OR NEW.created_change_seq != OLD.created_change_seq
          BEGIN
            SELECT RAISE(
              ABORT, 'Budget reservation creation sequence is immutable'
            );
          END;
          CREATE TRIGGER budget_reservation_snapshot_delete
          BEFORE DELETE ON budget_reservations
          BEGIN
            SELECT RAISE(ABORT, 'Budget reservation is append-only');
          END;
          CREATE TRIGGER budget_charge_snapshot_insert
          BEFORE INSERT ON budget_charge_entries
          WHEN NEW.change_seq IS NULL
            OR NEW.change_seq > (
              SELECT last_change_seq FROM budget_accounting_state
              WHERE singleton = 1
            )
            OR NEW.change_seq < (
              SELECT created_change_seq FROM budget_reservations
              WHERE budget_uid = NEW.budget_uid
                AND turn_uid = NEW.turn_uid
            )
            OR NEW.change_seq > COALESCE(
              (
                SELECT released_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid
                  AND turn_uid = NEW.turn_uid
              ),
              NEW.change_seq
            )
          BEGIN
            SELECT RAISE(
              ABORT, 'missing Budget charge snapshot sequence'
            );
          END;
          CREATE TRIGGER budget_charge_snapshot_update
          BEFORE UPDATE ON budget_charge_entries
          BEGIN
            SELECT RAISE(ABORT, 'Budget charge is immutable');
          END;
          CREATE TRIGGER budget_charge_snapshot_delete
          BEFORE DELETE ON budget_charge_entries
          BEGIN
            SELECT RAISE(ABORT, 'Budget charge is append-only');
          END;
        `);
        const revisions = database.query(
          `SELECT budget_uid, revision_count, message
           FROM budget_revisions
           ORDER BY budget_uid, revision_count`,
        ).all() as Array<{
          budget_uid: string;
          revision_count: number;
          message: SQLiteBlob;
        }>;
        const insertProjection = database.query(
          `INSERT INTO budget_revision_projection(
             budget_uid, revision_count, container_kind, space_uid, state,
             created_seconds, created_nanos
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const revision of revisions) {
          const budget = decodeStoredCanonical(
            BudgetSchema,
            revision.message,
            "stored Budget revision migration source is invalid",
          );
          validateStoredBudgetShape(budget);
          const scope = requireMessage(budget.scope, "Budget.scope");
          const createdAt = requireMessage(
            budget.createdAt,
            "Budget.created_at",
          );
          if (
            budget.budgetUid !== revision.budget_uid ||
            budget.revisionCount !== revision.revision_count
          ) {
            throw new DurableLedgerInvariantError(
              "stored Budget revision migration identity is invalid",
            );
          }
          insertProjection.run(
            budget.budgetUid,
            budget.revisionCount,
            scope.container.case === "hostWide" ? 1 : 2,
            scope.container.case === "spaceUid"
              ? scope.container.value
              : null,
            budget.state,
            createdAt.seconds,
            createdAt.nanos,
          );
        }
      } else {
        const requiredObjects = [
          ["table", "budget_snapshot_schema_state"],
          ["table", "budget_revision_projection"],
          ["index", "budget_revision_projection_list"],
          ["trigger", "budget_revision_projection_update"],
          ["trigger", "budget_revision_projection_delete"],
          ["trigger", "budget_revision_update"],
          ["trigger", "budget_revision_delete"],
          ["index", "budget_reservations_snapshot"],
          ["index", "budget_charge_entries_snapshot"],
          ["trigger", "budget_reservation_snapshot_insert"],
          ["trigger", "budget_reservation_snapshot_release"],
          ["trigger", "budget_reservation_snapshot_sequence_update"],
          ["trigger", "budget_reservation_snapshot_delete"],
          ["trigger", "budget_charge_snapshot_insert"],
          ["trigger", "budget_charge_snapshot_update"],
          ["trigger", "budget_charge_snapshot_delete"],
        ] as const;
        const invalidRows = (
          database.query(
            `SELECT COUNT(*) AS count
             FROM budget_reservations
             WHERE created_change_seq IS NULL
               OR (released_at IS NULL) !=
                  (released_change_seq IS NULL)`,
          ).get() as { count: number }
        ).count +
          (
            database.query(
              `SELECT COUNT(*) AS count
               FROM budget_charge_entries
               WHERE change_seq IS NULL`,
            ).get() as { count: number }
          ).count;
        if (
          invalidRows !== 0 ||
          (() => {
            const marker = database.query(
              `SELECT schema_sha256, minimum_snapshot_seq
               FROM budget_snapshot_schema_state WHERE singleton = 1`,
            ).get() as {
              schema_sha256: SQLiteBlob;
              minimum_snapshot_seq: SQLiteBlob;
            } | null;
            return marker === null ||
              (
                !bytesEqual(
                  marker.schema_sha256,
                  BUDGET_SNAPSHOT_SCHEMA_V30_SHA256,
                ) &&
                !bytesEqual(
                  marker.schema_sha256,
                  BUDGET_SNAPSHOT_SCHEMA_V31_SHA256,
                )
              ) ||
              decodeSequence(marker.minimum_snapshot_seq) >
                decodeSequence(
                  (database.query(
                    `SELECT last_change_seq FROM budget_accounting_state
                     WHERE singleton = 1`,
                  ).get() as { last_change_seq: SQLiteBlob }).last_change_seq,
                );
          })() ||
          requiredObjects.some(([type, name]) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = ? AND name = ?`,
            ).get(type, name) === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "schema v29 contains an invalid future Budget snapshot schema",
          );
        }
      }
      const projectedRevisions = database.query(
        `SELECT revision.budget_uid, revision.revision_count,
                revision.message, projection.container_kind,
                projection.space_uid, projection.state,
                projection.created_seconds, projection.created_nanos
         FROM budget_revisions AS revision
         LEFT JOIN budget_revision_projection AS projection
           ON projection.budget_uid = revision.budget_uid
          AND projection.revision_count = revision.revision_count
         ORDER BY revision.budget_uid, revision.revision_count`,
      ).all() as Array<{
        budget_uid: string;
        revision_count: number;
        message: SQLiteBlob;
        container_kind: number | null;
        space_uid: string | null;
        state: number | null;
        created_seconds: number | bigint | null;
        created_nanos: number | null;
      }>;
      for (const revision of projectedRevisions) {
        const budget = decodeStoredCanonical(
          BudgetSchema,
          revision.message,
          "stored Budget revision projection source is invalid",
        );
        validateStoredBudgetShape(budget);
        const scope = requireMessage(budget.scope, "Budget.scope");
        const createdAt = requireMessage(
          budget.createdAt,
          "Budget.created_at",
        );
        if (
          budget.budgetUid !== revision.budget_uid ||
          budget.revisionCount !== revision.revision_count ||
          revision.container_kind !==
            (scope.container.case === "hostWide" ? 1 : 2) ||
          revision.space_uid !==
            (scope.container.case === "spaceUid"
              ? scope.container.value
              : null) ||
          revision.state !== budget.state ||
          BigInt(revision.created_seconds ?? -1) !== createdAt.seconds ||
          revision.created_nanos !== createdAt.nanos
        ) {
          throw new DurableLedgerInvariantError(
            "stored Budget revision projection is invalid",
          );
        }
      }
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v30 Budget snapshot migration violates foreign keys",
        );
      }
      database.exec("PRAGMA user_version = 30;");
    });
    migrateV30.immediate();
    version = 30;
  }
  if (version === 30) {
    const migrateV31 = database.transaction(() => {
      const futureObjects = [
        "budget_cap_replans",
        "budget_reservation_adjustments",
        "execution_lease_budget_invalidations",
      ];
      const futureObjectCount = futureObjects.filter((name) =>
        database.query(
          `SELECT 1 FROM sqlite_master
           WHERE type = 'table' AND name = ?`,
        ).get(name) !== null
      ).length;
      if (
        futureObjectCount !== 0 &&
        futureObjectCount !== futureObjects.length
      ) {
        throw new DurableLedgerInvariantError(
          "schema v30 contains a partial future Budget replan schema",
        );
      }
      if (futureObjectCount === 0) {
        database.exec(`
        CREATE TABLE budget_cap_replans (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          revision_count INTEGER NOT NULL,
          previous_revision_count INTEGER NOT NULL,
          change_seq BLOB UNIQUE NOT NULL CHECK(length(change_seq) = 8),
          policy_revision_sha256 BLOB NOT NULL
            CHECK(length(policy_revision_sha256) = 32),
          adjusted_reservation_set_sha256 BLOB NOT NULL
            CHECK(length(adjusted_reservation_set_sha256) = 32),
          invalidated_lease_set_sha256 BLOB NOT NULL
            CHECK(length(invalidated_lease_set_sha256) = 32),
          replanned_at BLOB NOT NULL CHECK(length(replanned_at) > 0),
          replan_sha256 BLOB NOT NULL CHECK(length(replan_sha256) = 32),
          PRIMARY KEY(budget_uid, revision_count),
          UNIQUE(budget_uid, revision_count, change_seq),
          FOREIGN KEY(budget_uid, revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(budget_uid, previous_revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(change_seq)
            REFERENCES budget_revisions(change_seq),
          CHECK(revision_count = previous_revision_count + 1)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_reservation_adjustments (
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL
            CHECK(length(reservation_sha256) = 32),
          old_remaining_token_count BLOB,
          new_remaining_token_count BLOB,
          released_token_count BLOB NOT NULL CHECK(length(released_token_count) = 8),
          cost_currency_ref TEXT,
          old_remaining_cost_micros BLOB,
          new_remaining_cost_micros BLOB,
          released_cost_micros BLOB NOT NULL CHECK(length(released_cost_micros) = 8),
          adjustment_sha256 BLOB NOT NULL CHECK(length(adjustment_sha256) = 32),
          PRIMARY KEY(budget_uid, turn_uid, revision_count),
          UNIQUE(budget_uid, revision_count, adjustment_sha256),
          FOREIGN KEY(budget_uid, revision_count, change_seq)
            REFERENCES budget_cap_replans(
              budget_uid, revision_count, change_seq
            ),
          FOREIGN KEY(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          ) REFERENCES budget_reservations(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          ),
          CHECK(
            (old_remaining_token_count IS NULL
              AND new_remaining_token_count IS NULL)
            OR
            (length(old_remaining_token_count) = 8
              AND length(new_remaining_token_count) = 8)
          ),
          CHECK(
            (cost_currency_ref IS NULL
              AND old_remaining_cost_micros IS NULL
              AND new_remaining_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(old_remaining_cost_micros) = 8
              AND length(new_remaining_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_reservation_adjustments_snapshot
          ON budget_reservation_adjustments(
            budget_uid, window_key, change_seq, turn_uid
          );

        CREATE TABLE execution_lease_budget_invalidations (
          execution_lease_uid TEXT NOT NULL,
          budget_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          turn_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL
            CHECK(length(reservation_sha256) = 32),
          prior_lease_state INTEGER NOT NULL CHECK(prior_lease_state IN (1, 2)),
          maximum_additional_token_count BLOB,
          cost_currency_ref TEXT,
          maximum_additional_cost_micros BLOB,
          invalidated_at BLOB NOT NULL CHECK(length(invalidated_at) > 0),
          invalidation_sha256 BLOB NOT NULL CHECK(length(invalidation_sha256) = 32),
          PRIMARY KEY(execution_lease_uid, budget_uid, revision_count),
          UNIQUE(budget_uid, revision_count, invalidation_sha256),
          FOREIGN KEY(budget_uid, revision_count, change_seq)
            REFERENCES budget_cap_replans(
              budget_uid, revision_count, change_seq
            ),
          FOREIGN KEY(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ) REFERENCES execution_lease_budget_bindings(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ),
          CHECK(
            maximum_additional_token_count IS NULL
            OR length(maximum_additional_token_count) = 8
          ),
          CHECK(
            (cost_currency_ref IS NULL
              AND maximum_additional_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(maximum_additional_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX execution_lease_budget_invalidations_live
          ON execution_lease_budget_invalidations(
            execution_lease_uid, budget_uid, revision_count
          );

        CREATE TRIGGER budget_cap_replan_update
        BEFORE UPDATE ON budget_cap_replans
        BEGIN
          SELECT RAISE(ABORT, 'Budget cap replan is immutable');
        END;
        CREATE TRIGGER budget_cap_replan_delete
        BEFORE DELETE ON budget_cap_replans
        BEGIN
          SELECT RAISE(ABORT, 'Budget cap replan is append-only');
        END;
        CREATE TRIGGER budget_reservation_adjustment_update
        BEFORE UPDATE ON budget_reservation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget reservation adjustment is immutable');
        END;
        CREATE TRIGGER budget_reservation_adjustment_delete
        BEFORE DELETE ON budget_reservation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget reservation adjustment is append-only');
        END;
        CREATE TRIGGER execution_lease_budget_invalidation_update
        BEFORE UPDATE ON execution_lease_budget_invalidations
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease Budget invalidation is immutable');
        END;
        CREATE TRIGGER execution_lease_budget_invalidation_delete
        BEFORE DELETE ON execution_lease_budget_invalidations
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease Budget invalidation is append-only');
        END;

        `);
      } else {
        const requiredObjects = [
          ["index", "budget_reservation_adjustments_snapshot"],
          ["index", "execution_lease_budget_invalidations_live"],
          ["trigger", "budget_cap_replan_update"],
          ["trigger", "budget_cap_replan_delete"],
          ["trigger", "budget_reservation_adjustment_update"],
          ["trigger", "budget_reservation_adjustment_delete"],
          ["trigger", "execution_lease_budget_invalidation_update"],
          ["trigger", "execution_lease_budget_invalidation_delete"],
        ] as const;
        if (
          requiredObjects.some(([type, name]) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = ? AND name = ?`,
            ).get(type, name) === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "schema v30 contains an incomplete future Budget replan schema",
          );
        }
      }
      database.exec(`
        UPDATE budget_snapshot_schema_state
        SET schema_sha256 = X'${
          Buffer.from(BUDGET_SNAPSHOT_SCHEMA_V31_SHA256).toString("hex")
        }'
        WHERE singleton = 1;
        PRAGMA user_version = 31;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v31 Budget replan migration violates foreign keys",
        );
      }
    });
    migrateV31.immediate();
    version = 31;
  }
  if (version === 31) {
    const migrateV32 = database.transaction(() => {
      const futureObjects = [
        "budget_preconsume_generation_teardown_requests",
        "budget_preconsume_generation_teardown_receipts",
      ];
      const futureObjectCount = futureObjects.filter((name) =>
        database.query(
          `SELECT 1 FROM sqlite_master
           WHERE type = 'table' AND name = ?`,
        ).get(name) !== null
      ).length;
      if (
        futureObjectCount !== 0 &&
        futureObjectCount !== futureObjects.length
      ) {
        throw new DurableLedgerInvariantError(
          "schema v31 contains a partial future Budget teardown schema",
        );
      }
      if (futureObjectCount === 0) {
        database.exec(`
          CREATE UNIQUE INDEX execution_lease_worker_generation_identity_v32
            ON execution_lease_worker_generations(
              execution_lease_uid, worker_generation
            );

          CREATE TABLE budget_preconsume_generation_teardown_requests (
            predecessor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
              REFERENCES execution_leases(execution_lease_uid),
            turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
            agent_session_uid TEXT NOT NULL
              REFERENCES agent_sessions(agent_session_uid),
            worker_generation BLOB NOT NULL UNIQUE
              CHECK(
                length(worker_generation) = 8
                AND worker_generation != zeroblob(8)
              ),
            predecessor_lease_sha256 BLOB NOT NULL
              CHECK(length(predecessor_lease_sha256) = 32),
            invalidation_set_sha256 BLOB NOT NULL
              CHECK(length(invalidation_set_sha256) = 32),
            idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
            request_sha256 BLOB NOT NULL UNIQUE
              CHECK(length(request_sha256) = 32),
            request BLOB NOT NULL CHECK(length(request) > 0),
            requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
            UNIQUE(
              predecessor_execution_lease_uid,
              worker_generation,
              request_sha256
            ),
            FOREIGN KEY(
              predecessor_execution_lease_uid, worker_generation
            ) REFERENCES execution_lease_worker_generations(
              execution_lease_uid, worker_generation
            )
          ) STRICT, WITHOUT ROWID;

          CREATE TABLE budget_preconsume_generation_teardown_receipts (
            predecessor_execution_lease_uid TEXT PRIMARY KEY NOT NULL,
            worker_generation BLOB NOT NULL
              CHECK(
                length(worker_generation) = 8
                AND worker_generation != zeroblob(8)
              ),
            teardown_request_sha256 BLOB NOT NULL
              CHECK(length(teardown_request_sha256) = 32),
            native_proof BLOB NOT NULL CHECK(length(native_proof) = 40),
            native_proof_sha256 BLOB NOT NULL
              CHECK(length(native_proof_sha256) = 32),
            observed_at BLOB NOT NULL CHECK(length(observed_at) > 0),
            recorded_at BLOB NOT NULL CHECK(length(recorded_at) > 0),
            receipt_sha256 BLOB NOT NULL UNIQUE
              CHECK(length(receipt_sha256) = 32),
            receipt BLOB NOT NULL CHECK(length(receipt) > 0),
            FOREIGN KEY(
              predecessor_execution_lease_uid, worker_generation,
              teardown_request_sha256
            ) REFERENCES budget_preconsume_generation_teardown_requests(
              predecessor_execution_lease_uid, worker_generation,
              request_sha256
            )
          ) STRICT, WITHOUT ROWID;

          CREATE TRIGGER budget_preconsume_generation_teardown_request_update
          BEFORE UPDATE ON budget_preconsume_generation_teardown_requests
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget pre-consume generation teardown request is immutable'
            );
          END;
          CREATE TRIGGER budget_preconsume_generation_teardown_request_delete
          BEFORE DELETE ON budget_preconsume_generation_teardown_requests
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget pre-consume generation teardown request is append-only'
            );
          END;
          CREATE TRIGGER budget_preconsume_generation_teardown_receipt_update
          BEFORE UPDATE ON budget_preconsume_generation_teardown_receipts
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget pre-consume generation teardown receipt is immutable'
            );
          END;
          CREATE TRIGGER budget_preconsume_generation_teardown_receipt_delete
          BEFORE DELETE ON budget_preconsume_generation_teardown_receipts
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget pre-consume generation teardown receipt is append-only'
            );
          END;
        `);
      } else {
        const requiredObjects = [
          ["index", "execution_lease_worker_generation_identity_v32"],
          ["trigger", "budget_preconsume_generation_teardown_request_update"],
          ["trigger", "budget_preconsume_generation_teardown_request_delete"],
          ["trigger", "budget_preconsume_generation_teardown_receipt_update"],
          ["trigger", "budget_preconsume_generation_teardown_receipt_delete"],
        ] as const;
        if (
          requiredObjects.some(([type, name]) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = ? AND name = ?`,
            ).get(type, name) === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "schema v31 contains an incomplete future Budget teardown schema",
          );
        }
      }
      database.exec("PRAGMA user_version = 32;");
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v32 Budget teardown migration violates foreign keys",
        );
      }
    });
    migrateV32.immediate();
    version = 32;
  }
  if (version === 32) {
    const migrateV33 = database.transaction(() => {
      const futureObjects = [
        "budget_consumed_lease_supersessions",
        "budget_consumed_lease_supersession_finalizations",
      ];
      const futureObjectCount = futureObjects.filter((name) =>
        database.query(
          `SELECT 1 FROM sqlite_master
           WHERE type = 'table' AND name = ?`,
        ).get(name) !== null
      ).length;
      if (
        futureObjectCount !== 0 &&
        futureObjectCount !== futureObjects.length
      ) {
        throw new DurableLedgerInvariantError(
          "schema v32 contains a partial future Budget supersession schema",
        );
      }
      if (futureObjectCount === 0) {
        database.exec(`
        DROP INDEX execution_lease_interruptions_state;
        ALTER TABLE execution_lease_interruption_finalizations
          RENAME TO execution_lease_interruption_finalizations_v32;
        ALTER TABLE execution_lease_interruptions
          RENAME TO execution_lease_interruptions_v32;

        CREATE TABLE execution_lease_interruptions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL CHECK(prior_state IN (1, 2)),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(reason_ref IN (
            'turn_cancelled', 'dispatch_cancelled', 'autonomy_stopped',
            'grant_revoked', 'approval_client_revoked',
            'budget_cap_decreased', 'lease_expired',
            'wall_time_exceeded', 'host_shutdown'
          )),
          revoke_request_sha256 BLOB NOT NULL
            CHECK(length(revoke_request_sha256) = 32),
          revoke_request BLOB NOT NULL CHECK(length(revoke_request) > 0),
          worker_generation BLOB
            CHECK(worker_generation IS NULL OR length(worker_generation) = 8),
          force_at BLOB,
          interruption_sha256 BLOB
            CHECK(
              interruption_sha256 IS NULL
              OR length(interruption_sha256) = 32
            ),
          interruption BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          requesting_participant_uid TEXT
            REFERENCES participants(participant_uid),
          CHECK(
            (state = 5
              AND reason_ref IN ('lease_expired', 'wall_time_exceeded'))
            OR
            (state = 4
              AND reason_ref NOT IN ('lease_expired', 'wall_time_exceeded'))
          ),
          CHECK(
            (prior_state = 1
              AND worker_generation IS NULL
              AND force_at IS NULL
              AND interruption_sha256 IS NULL
              AND interruption IS NULL)
            OR
            (prior_state = 2
              AND length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
              AND length(force_at) > 0
              AND length(interruption_sha256) = 32
              AND length(interruption) > 0)
          )
        ) STRICT;
        CREATE INDEX execution_lease_interruptions_state
          ON execution_lease_interruptions(state, execution_lease_uid);
        INSERT INTO execution_lease_interruptions(
          execution_lease_uid, prior_state, state, reason_ref,
          revoke_request_sha256, revoke_request, worker_generation,
          force_at, interruption_sha256, interruption, requested_at,
          requesting_participant_uid
        )
        SELECT execution_lease_uid, prior_state, state, reason_ref,
          revoke_request_sha256, revoke_request, worker_generation,
          force_at, interruption_sha256, interruption, requested_at,
          requesting_participant_uid
        FROM execution_lease_interruptions_v32;

        CREATE TABLE execution_lease_interruption_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          cleanup_disposition INTEGER NOT NULL
            CHECK(cleanup_disposition IN (1, 2, 3)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0)
        ) STRICT;
        INSERT INTO execution_lease_interruption_finalizations(
          execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq,
          finalized_at
        )
        SELECT execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq,
          finalized_at
        FROM execution_lease_interruption_finalizations_v32;
        DROP TABLE execution_lease_interruption_finalizations_v32;
        DROP TABLE execution_lease_interruptions_v32;

        CREATE TABLE budget_consumed_lease_supersessions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL,
          budget_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          invalidation_sha256 BLOB NOT NULL
            CHECK(length(invalidation_sha256) = 32),
          worker_generation BLOB NOT NULL
            CHECK(
              length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
            ),
          interruption_sha256 BLOB NOT NULL
            CHECK(length(interruption_sha256) = 32),
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          supersession_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(supersession_sha256) = 32),
          FOREIGN KEY(
            execution_lease_uid, budget_uid, revision_count
          ) REFERENCES execution_lease_budget_invalidations(
            execution_lease_uid, budget_uid, revision_count
          ),
          FOREIGN KEY(execution_lease_uid)
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          FOREIGN KEY(execution_lease_uid, worker_generation)
            REFERENCES execution_lease_worker_generations(
              execution_lease_uid, worker_generation
            )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE budget_consumed_lease_supersession_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES budget_consumed_lease_supersessions(
              execution_lease_uid
            ),
          cleanup_disposition INTEGER NOT NULL
            CHECK(cleanup_disposition IN (1, 2, 3)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL
            CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response_sha256 BLOB NOT NULL
            CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          worker_generation BLOB NOT NULL
            CHECK(
              length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
            ),
          interruption_sha256 BLOB NOT NULL
            CHECK(length(interruption_sha256) = 32),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0),
          finalization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(finalization_sha256) = 32)
        ) STRICT, WITHOUT ROWID;

        CREATE TRIGGER budget_consumed_lease_supersession_update
        BEFORE UPDATE ON budget_consumed_lease_supersessions
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession is immutable'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_delete
        BEFORE DELETE ON budget_consumed_lease_supersessions
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession is append-only'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_finalization_update
        BEFORE UPDATE ON budget_consumed_lease_supersession_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession finalization is immutable'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_finalization_delete
        BEFORE DELETE ON budget_consumed_lease_supersession_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession finalization is append-only'
          );
        END;

        PRAGMA user_version = 33;
      `);
      } else {
        const requiredObjects = [
          ["index", "execution_lease_interruptions_state"],
          ["trigger", "budget_consumed_lease_supersession_update"],
          ["trigger", "budget_consumed_lease_supersession_delete"],
          [
            "trigger",
            "budget_consumed_lease_supersession_finalization_update",
          ],
          [
            "trigger",
            "budget_consumed_lease_supersession_finalization_delete",
          ],
        ] as const;
        if (
          requiredObjects.some(([type, name]) =>
            database.query(
              `SELECT 1 FROM sqlite_master
               WHERE type = ? AND name = ?`,
            ).get(type, name) === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "schema v32 contains an incomplete future Budget supersession schema",
          );
        }
        database.exec("PRAGMA user_version = 33;");
      }
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v33 Budget supersession migration violates foreign keys",
        );
      }
    });
    migrateV33.immediate();
    version = 33;
  }
  if (version === 33) {
    const markerAlreadyV34 = (database.query(
      `SELECT COUNT(*) AS count
       FROM pragma_table_info('budget_threshold_markers')
       WHERE name = 'marker_sha256'`,
    ).get() as { count: number }).count === 1;
    if (markerAlreadyV34) {
      database.exec("PRAGMA user_version = 34");
      version = 34;
    } else {
      const migrateV34 = database.transaction(() => {
        database.exec(`
        ALTER TABLE budget_threshold_markers
          RENAME TO budget_threshold_markers_v33;

        DROP TABLE IF EXISTS budget_threshold_schema_state;
        CREATE TABLE budget_threshold_schema_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32),
          minimum_change_seq BLOB NOT NULL CHECK(length(minimum_change_seq) = 8)
        ) STRICT;
        INSERT INTO budget_threshold_schema_state(
          singleton, schema_sha256, minimum_change_seq
        )
        SELECT 1, X'${
          Buffer.from(BUDGET_THRESHOLD_SCHEMA_V34_SHA256).toString("hex")
        }', last_change_seq
        FROM budget_accounting_state WHERE singleton = 1;

        CREATE TABLE budget_threshold_markers (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          threshold_percent INTEGER NOT NULL
            CHECK(threshold_percent BETWEEN 1 AND 99),
          policy_revision_count INTEGER NOT NULL,
          window_kind INTEGER NOT NULL CHECK(window_kind BETWEEN 1 AND 6),
          window_starts_seconds INTEGER,
          window_starts_nanos INTEGER
            CHECK(
              window_starts_nanos IS NULL
              OR window_starts_nanos BETWEEN 0 AND 999999999
            ),
          window_ends_seconds INTEGER,
          window_ends_nanos INTEGER
            CHECK(
              window_ends_nanos IS NULL
              OR window_ends_nanos BETWEEN 0 AND 999999999
            ),
          first_turn_uid TEXT NOT NULL,
          first_revision_count INTEGER NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          ledger_seq BLOB NOT NULL CHECK(length(ledger_seq) = 8),
          prior_spent_cost_micros BLOB NOT NULL
            CHECK(length(prior_spent_cost_micros) = 8),
          crossing_spent_cost_micros BLOB NOT NULL
            CHECK(length(crossing_spent_cost_micros) = 8),
          limit_cost_micros BLOB NOT NULL
            CHECK(length(limit_cost_micros) = 8),
          values_redacted INTEGER NOT NULL
            CHECK(values_redacted IN (0, 1)),
          marker_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(marker_sha256) = 32),
          PRIMARY KEY(budget_uid, window_key, threshold_percent),
          FOREIGN KEY(budget_uid, policy_revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(budget_uid, first_turn_uid, first_revision_count)
            REFERENCES budget_charge_entries(
              budget_uid, turn_uid, revision_count
            ),
          FOREIGN KEY(space_uid, ledger_seq)
            REFERENCES space_ledger(space_uid, seq),
          CHECK(
            (
              window_kind = 1
              AND window_starts_seconds IS NULL
              AND window_starts_nanos IS NULL
              AND window_ends_seconds IS NULL
              AND window_ends_nanos IS NULL
            )
            OR
            (
              window_kind BETWEEN 2 AND 6
              AND window_starts_seconds IS NOT NULL
              AND window_starts_nanos IS NOT NULL
              AND window_ends_seconds IS NOT NULL
              AND window_ends_nanos IS NOT NULL
            )
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_threshold_markers_first_charge
          ON budget_threshold_markers(
            budget_uid, first_turn_uid, first_revision_count
          );
        CREATE TRIGGER budget_threshold_marker_update
        BEFORE UPDATE ON budget_threshold_markers
        BEGIN
          SELECT RAISE(ABORT, 'Budget threshold marker is immutable');
        END;
        CREATE TRIGGER budget_threshold_marker_delete
        BEFORE DELETE ON budget_threshold_markers
        BEGIN
          SELECT RAISE(ABORT, 'Budget threshold marker is append-only');
        END;
      `);
      const oldRows = database.query(
        `SELECT marker.budget_uid, marker.window_key,
                marker.threshold_percent, marker.first_turn_uid,
                marker.first_revision_count, marker.space_uid,
                marker.ledger_seq, marker.spent_cost_micros,
                marker.limit_cost_micros, marker.values_redacted,
                window.kind, window.starts_at, window.ends_at,
                charge.budget_revision_count, charge.change_seq,
                charge.cost_delta_micros,
                revision.message AS budget_message
         FROM budget_threshold_markers_v33 AS marker
         JOIN budget_windows AS window
           ON window.budget_uid = marker.budget_uid
          AND window.window_key = marker.window_key
         JOIN budget_charge_entries AS charge
           ON charge.budget_uid = marker.budget_uid
          AND charge.turn_uid = marker.first_turn_uid
          AND charge.revision_count = marker.first_revision_count
         JOIN budget_revisions AS revision
           ON revision.budget_uid = charge.budget_uid
          AND revision.revision_count = charge.budget_revision_count
         ORDER BY marker.budget_uid, marker.window_key,
                  marker.threshold_percent`,
      ).all() as Array<{
        budget_uid: string;
        window_key: SQLiteBlob;
        threshold_percent: number;
        first_turn_uid: string;
        first_revision_count: number;
        space_uid: string;
        ledger_seq: SQLiteBlob;
        spent_cost_micros: SQLiteBlob | null;
        limit_cost_micros: SQLiteBlob | null;
        values_redacted: number;
        kind: number;
        starts_at: SQLiteBlob | null;
        ends_at: SQLiteBlob | null;
        budget_revision_count: number;
        change_seq: SQLiteBlob;
        cost_delta_micros: SQLiteBlob | null;
        budget_message: SQLiteBlob;
      }>;
      const insertMarker = database.query(
        `INSERT INTO budget_threshold_markers(
           budget_uid, window_key, threshold_percent,
           policy_revision_count, window_kind,
           window_starts_seconds, window_starts_nanos,
           window_ends_seconds, window_ends_nanos,
           first_turn_uid, first_revision_count, space_uid, ledger_seq,
           prior_spent_cost_micros, crossing_spent_cost_micros,
           limit_cost_micros, values_redacted, marker_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of oldRows) {
        if (
          row.kind === BudgetWindowKind.ROLLING ||
          row.cost_delta_micros === null
        ) {
          throw new DurableLedgerInvariantError(
            "schema v33 contains an invalid rolling threshold marker",
          );
        }
        const budget = decodeStoredCanonical(
          BudgetSchema,
          row.budget_message,
          "stored migrated threshold Budget revision is invalid",
        );
        const caps = requireMessage(budget.caps, "Budget.caps");
        const maximumCost = requireMessage(
          caps.maximumCost,
          "Budget maximum_cost",
        );
        const window: ConcreteBudgetWindow = {
          kind: row.kind as BudgetWindowKind,
          ...(row.starts_at === null
            ? {}
            : {
              startsAt: decodeStoredCanonical(
                TimestampSchema,
                row.starts_at,
                "stored migrated threshold window start is invalid",
              ),
            }),
          ...(row.ends_at === null
            ? {}
            : {
              endsAt: decodeStoredCanonical(
                TimestampSchema,
                row.ends_at,
                "stored migrated threshold window end is invalid",
              ),
            }),
        };
        const priorRows = database.query(
          `SELECT cost_delta_micros
           FROM budget_charge_entries
           WHERE budget_uid = ? AND window_key = ? AND change_seq < ?`,
        ).all(
          row.budget_uid,
          row.window_key,
          row.change_seq,
        ) as Array<{ cost_delta_micros: SQLiteBlob | null }>;
        const priorSpent = priorRows.reduce(
          (sum, prior) =>
            sum +
            (prior.cost_delta_micros === null
              ? 0n
              : decodeSequence(prior.cost_delta_micros)),
          0n,
        );
        const crossingSpent =
          priorSpent + decodeSequence(row.cost_delta_micros);
        const hostWide =
          budget.scope?.container.case === "hostWide";
        if (
          budget.budgetUid !== row.budget_uid ||
          budget.revisionCount !== row.budget_revision_count ||
          !budget.warningThresholdPercents.includes(
            row.threshold_percent,
          ) ||
          !bytesEqual(budgetWindowDigest(window), row.window_key) ||
          priorSpent * 100n >=
            maximumCost.amountMicros * BigInt(row.threshold_percent) ||
          crossingSpent * 100n <
            maximumCost.amountMicros * BigInt(row.threshold_percent) ||
          hostWide !== (row.values_redacted === 1) ||
          (hostWide
            ? row.spent_cost_micros !== null ||
              row.limit_cost_micros !== null
            : row.spent_cost_micros === null ||
              row.limit_cost_micros === null ||
              decodeSequence(row.spent_cost_micros) !== crossingSpent ||
              decodeSequence(row.limit_cost_micros) !==
                maximumCost.amountMicros)
        ) {
          throw new DurableLedgerInvariantError(
            "schema v33 threshold marker cannot be migrated",
          );
        }
        const markerSha256 = budgetThresholdMarkerDigest({
          budgetUid: row.budget_uid,
          policyRevisionCount: row.budget_revision_count,
          window,
          windowKey: row.window_key,
          thresholdPercent: row.threshold_percent,
          firstTurnUid: row.first_turn_uid,
          firstRevisionCount: row.first_revision_count,
          spaceUid: row.space_uid,
          ledgerSeq: row.ledger_seq,
          priorSpentCostMicros: priorSpent,
          crossingSpentCostMicros: crossingSpent,
          limitCostMicros: maximumCost.amountMicros,
          valuesRedacted: hostWide,
        });
        insertMarker.run(
          row.budget_uid,
          row.window_key,
          row.threshold_percent,
          row.budget_revision_count,
          row.kind,
          window.startsAt === undefined
            ? null
            : Number(window.startsAt.seconds),
          window.startsAt?.nanos ?? null,
          window.endsAt === undefined
            ? null
            : Number(window.endsAt.seconds),
          window.endsAt?.nanos ?? null,
          row.first_turn_uid,
          row.first_revision_count,
          row.space_uid,
          row.ledger_seq,
          encodeSequence(priorSpent),
          encodeSequence(crossingSpent),
          encodeSequence(maximumCost.amountMicros),
          hostWide ? 1 : 0,
          markerSha256,
        );
      }
      database.exec(`
        DROP TABLE budget_threshold_markers_v33;
        PRAGMA user_version = 34;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v34 Budget threshold migration violates foreign keys",
        );
      }
      });
      migrateV34.immediate();
      version = 34;
    }
  }
  if (version === 34) {
    const lifecycleAlreadyV35 = database.query(
      `SELECT 1 FROM sqlite_master
       WHERE type = 'table'
         AND name = 'execution_lease_budget_binding_lifecycle'`,
    ).get() !== null;
    if (lifecycleAlreadyV35) {
      const requiredObjects = [
        ["table", "budget_binding_lifecycle_schema_state"],
        ["trigger", "execution_lease_budget_binding_lifecycle_update"],
        ["trigger", "execution_lease_budget_binding_lifecycle_delete"],
        ["trigger", "budget_binding_lifecycle_schema_state_update"],
        ["trigger", "budget_binding_lifecycle_schema_state_delete"],
      ] as const;
      if (
        requiredObjects.some(([type, name]) =>
          database.query(
            `SELECT 1 FROM sqlite_master
             WHERE type = ? AND name = ?`,
          ).get(type, name) === null
        )
      ) {
        throw new DurableLedgerInvariantError(
          "schema v34 contains an incomplete future Budget binding lifecycle schema",
        );
      }
      database.exec("PRAGMA user_version = 35");
      version = 35;
    } else {
      const migrateV35 = database.transaction(() => {
        database.exec(`
          CREATE TABLE budget_binding_lifecycle_schema_state (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
            schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32),
            minimum_change_seq BLOB NOT NULL
              CHECK(length(minimum_change_seq) = 8)
          ) STRICT;
          INSERT INTO budget_binding_lifecycle_schema_state(
            singleton, schema_sha256, minimum_change_seq
          )
          SELECT 1, X'${
            Buffer.from(
              BUDGET_BINDING_LIFECYCLE_SCHEMA_V35_SHA256,
            ).toString("hex")
          }', last_change_seq
          FROM budget_accounting_state WHERE singleton = 1;

          CREATE TABLE execution_lease_budget_binding_lifecycle (
            execution_lease_uid TEXT NOT NULL,
            budget_uid TEXT NOT NULL,
            turn_uid TEXT NOT NULL,
            budget_revision_count INTEGER NOT NULL,
            window_key BLOB NOT NULL CHECK(length(window_key) = 32),
            reservation_sha256 BLOB NOT NULL
              CHECK(length(reservation_sha256) = 32),
            created_change_seq BLOB NOT NULL
              CHECK(length(created_change_seq) = 8),
            PRIMARY KEY(execution_lease_uid, budget_uid),
            FOREIGN KEY(
              execution_lease_uid, budget_uid, turn_uid,
              budget_revision_count, window_key, reservation_sha256
            ) REFERENCES execution_lease_budget_bindings(
              execution_lease_uid, budget_uid, turn_uid,
              budget_revision_count, window_key, reservation_sha256
            )
          ) STRICT, WITHOUT ROWID;
          CREATE INDEX execution_lease_budget_binding_lifecycle_created
            ON execution_lease_budget_binding_lifecycle(
              created_change_seq, budget_uid, turn_uid
            );
          INSERT INTO execution_lease_budget_binding_lifecycle(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256,
            created_change_seq
          )
          SELECT binding.execution_lease_uid, binding.budget_uid,
                 binding.turn_uid, binding.budget_revision_count,
                 binding.window_key, binding.reservation_sha256,
                 reservation.created_change_seq
          FROM execution_lease_budget_bindings AS binding
          JOIN budget_reservations AS reservation
            ON reservation.budget_uid = binding.budget_uid
           AND reservation.turn_uid = binding.turn_uid
           AND reservation.budget_revision_count =
                binding.budget_revision_count
           AND reservation.window_key = binding.window_key
           AND reservation.reservation_sha256 =
                binding.reservation_sha256;

          CREATE TRIGGER execution_lease_budget_binding_lifecycle_update
          BEFORE UPDATE ON execution_lease_budget_binding_lifecycle
          BEGIN
            SELECT RAISE(
              ABORT,
              'ExecutionLease Budget binding lifecycle is immutable'
            );
          END;
          CREATE TRIGGER execution_lease_budget_binding_lifecycle_delete
          BEFORE DELETE ON execution_lease_budget_binding_lifecycle
          BEGIN
            SELECT RAISE(
              ABORT,
              'ExecutionLease Budget binding lifecycle is append-only'
            );
          END;
          CREATE TRIGGER budget_binding_lifecycle_schema_state_update
          BEFORE UPDATE ON budget_binding_lifecycle_schema_state
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget binding lifecycle schema state is immutable'
            );
          END;
          CREATE TRIGGER budget_binding_lifecycle_schema_state_delete
          BEFORE DELETE ON budget_binding_lifecycle_schema_state
          BEGIN
            SELECT RAISE(
              ABORT,
              'Budget binding lifecycle schema state is append-only'
            );
          END;

          PRAGMA user_version = 35;
        `);
        if (
          (database.query(
            "PRAGMA foreign_key_check",
          ).all() as unknown[]).length !== 0
        ) {
          throw new DurableLedgerInvariantError(
            "schema v35 Budget binding lifecycle migration violates foreign keys",
          );
        }
      });
      migrateV35.immediate();
      version = 35;
    }
  }
  if (version === 35) {
    const overrideAlreadyV36 = database.query(
      `SELECT 1 FROM sqlite_master
       WHERE type = 'table' AND name = 'budget_override_schema_state'`,
    ).get() !== null;
    if (overrideAlreadyV36) {
      const requiredObjects = [
        ["table", "ask_expiry_schedule"],
        ["table", "budget_dispatch_overrides"],
        ["table", "budget_override_reservation_components"],
        ["table", "budget_override_component_adjustments"],
        ["index", "ask_expiry_schedule_due"],
        ["index", "budget_dispatch_overrides_dispatch"],
        ["index", "budget_override_components_override"],
        ["trigger", "budget_dispatch_overrides_update"],
        ["trigger", "budget_dispatch_overrides_delete"],
        ["trigger", "budget_override_components_update"],
        ["trigger", "budget_override_components_delete"],
        ["trigger", "budget_override_component_adjustments_update"],
        ["trigger", "budget_override_component_adjustments_delete"],
        ["trigger", "ask_expiry_schedule_static_update"],
        ["trigger", "ask_expiry_schedule_resolution_update"],
        ["trigger", "ask_expiry_schedule_delete"],
        ["trigger", "budget_override_schema_state_update"],
        ["trigger", "budget_override_schema_state_delete"],
      ] as const;
      if (
        requiredObjects.some(([type, name]) =>
          database.query(
            "SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?",
          ).get(type, name) === null
        )
      ) {
        throw new DurableLedgerInvariantError(
          "schema v35 contains an incomplete future Budget override schema",
        );
      }
      const marker = database.query(
        `SELECT schema_sha256 FROM budget_override_schema_state
         WHERE singleton = 1`,
      ).get() as { schema_sha256: SQLiteBlob } | null;
      if (
        marker === null ||
        !bytesEqual(marker.schema_sha256, BUDGET_OVERRIDE_SCHEMA_V36_SHA256)
      ) {
        throw new DurableLedgerInvariantError(
          "schema v35 contains an invalid future Budget override marker",
        );
      }
      database.exec("PRAGMA user_version = 36");
      version = 36;
    } else {
      const migrateV36 = database.transaction(() => {
      database.exec(`
        CREATE TABLE budget_override_schema_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          schema_sha256 BLOB NOT NULL CHECK(length(schema_sha256) = 32),
          minimum_change_seq BLOB NOT NULL CHECK(length(minimum_change_seq) = 8)
        ) STRICT;
        INSERT INTO budget_override_schema_state(
          singleton, schema_sha256, minimum_change_seq
        )
        SELECT 1,
          X'${
            Buffer.from(BUDGET_OVERRIDE_SCHEMA_V36_SHA256).toString("hex")
          }',
          last_change_seq
        FROM budget_accounting_state WHERE singleton = 1;

        CREATE TABLE ask_expiry_schedule (
          ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          raised_seq BLOB NOT NULL CHECK(length(raised_seq) = 8),
          expires_seconds INTEGER NOT NULL
            CHECK(expires_seconds BETWEEN -62135596800 AND 253402300799),
          expires_nanos INTEGER NOT NULL
            CHECK(expires_nanos BETWEEN 0 AND 999999999),
          expiry_behavior INTEGER NOT NULL CHECK(expiry_behavior IN (1, 2)),
          default_option_key TEXT,
          resolved_seq BLOB CHECK(
            resolved_seq IS NULL OR length(resolved_seq) = 8
          ),
          schedule_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(schedule_sha256) = 32),
          UNIQUE(space_uid, raised_seq),
          UNIQUE(space_uid, resolved_seq),
          FOREIGN KEY(space_uid, raised_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, resolved_seq)
            REFERENCES space_ledger(space_uid, seq),
          CHECK(
            expiry_behavior != 2 OR length(default_option_key) > 0
          )
        ) STRICT;
        CREATE INDEX ask_expiry_schedule_due
          ON ask_expiry_schedule(
            resolved_seq, expires_seconds, expires_nanos, ask_uid
          );

        CREATE TABLE budget_dispatch_overrides (
          ask_uid TEXT NOT NULL REFERENCES asks(ask_uid),
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          selected_option_key TEXT NOT NULL
            CHECK(length(selected_option_key) > 0),
          budget_revision_count INTEGER NOT NULL
            CHECK(budget_revision_count BETWEEN 1 AND 4294967295),
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          allowance_message BLOB NOT NULL CHECK(length(allowance_message) > 0),
          resolved_seq BLOB NOT NULL CHECK(length(resolved_seq) = 8),
          decision_change_seq BLOB NOT NULL
            CHECK(length(decision_change_seq) = 8),
          resolution_sha256 BLOB NOT NULL CHECK(length(resolution_sha256) = 32),
          allowance_set_sha256 BLOB NOT NULL
            CHECK(length(allowance_set_sha256) = 32),
          override_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(override_sha256) = 32),
          PRIMARY KEY(ask_uid, budget_uid, dispatch_uid),
          UNIQUE(ask_uid, budget_uid, dispatch_uid, override_sha256),
          FOREIGN KEY(budget_uid, budget_revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(space_uid, resolved_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_dispatch_overrides_dispatch
          ON budget_dispatch_overrides(dispatch_uid, budget_uid);

        CREATE TABLE budget_override_reservation_components (
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          ask_uid TEXT NOT NULL,
          dispatch_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          override_sha256 BLOB NOT NULL CHECK(length(override_sha256) = 32),
          base_token_count BLOB,
          allowance_token_count BLOB,
          cost_currency_ref TEXT,
          base_cost_micros BLOB,
          allowance_cost_micros BLOB,
          component_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(component_sha256) = 32),
          PRIMARY KEY(budget_uid, turn_uid),
          FOREIGN KEY(
            budget_uid, turn_uid, budget_revision_count,
            window_key, reservation_sha256
          ) REFERENCES budget_reservations(
            budget_uid, turn_uid, budget_revision_count,
            window_key, reservation_sha256
          ),
          FOREIGN KEY(ask_uid, budget_uid, dispatch_uid, override_sha256)
            REFERENCES budget_dispatch_overrides(
              ask_uid, budget_uid, dispatch_uid, override_sha256
            ),
          CHECK(
            (base_token_count IS NULL AND allowance_token_count IS NULL)
            OR
            (length(base_token_count) = 8
              AND length(allowance_token_count) = 8)
          ),
          CHECK(
            (cost_currency_ref IS NULL
              AND base_cost_micros IS NULL
              AND allowance_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(base_cost_micros) = 8
              AND length(allowance_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX budget_override_components_override
          ON budget_override_reservation_components(
            ask_uid, budget_uid, dispatch_uid, turn_uid
          );

        CREATE TABLE budget_override_component_adjustments (
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          old_base_token_count BLOB,
          new_base_token_count BLOB,
          old_allowance_token_count BLOB,
          new_allowance_token_count BLOB,
          cost_currency_ref TEXT,
          old_base_cost_micros BLOB,
          new_base_cost_micros BLOB,
          old_allowance_cost_micros BLOB,
          new_allowance_cost_micros BLOB,
          adjustment_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(adjustment_sha256) = 32),
          PRIMARY KEY(budget_uid, turn_uid, revision_count),
          FOREIGN KEY(budget_uid, turn_uid)
            REFERENCES budget_override_reservation_components(
              budget_uid, turn_uid
            ),
          FOREIGN KEY(budget_uid, turn_uid, revision_count)
            REFERENCES budget_reservation_adjustments(
              budget_uid, turn_uid, revision_count
            ),
          CHECK(
            (old_base_token_count IS NULL
              AND new_base_token_count IS NULL
              AND old_allowance_token_count IS NULL
              AND new_allowance_token_count IS NULL)
            OR
            (length(old_base_token_count) = 8
              AND length(new_base_token_count) = 8
              AND length(old_allowance_token_count) = 8
              AND length(new_allowance_token_count) = 8)
          ),
          CHECK(
            (cost_currency_ref IS NULL
              AND old_base_cost_micros IS NULL
              AND new_base_cost_micros IS NULL
              AND old_allowance_cost_micros IS NULL
              AND new_allowance_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(old_base_cost_micros) = 8
              AND length(new_base_cost_micros) = 8
              AND length(old_allowance_cost_micros) = 8
              AND length(new_allowance_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TRIGGER budget_dispatch_overrides_update
        BEFORE UPDATE ON budget_dispatch_overrides
        BEGIN
          SELECT RAISE(ABORT, 'Budget Dispatch override is immutable');
        END;
        CREATE TRIGGER budget_dispatch_overrides_delete
        BEFORE DELETE ON budget_dispatch_overrides
        BEGIN
          SELECT RAISE(ABORT, 'Budget Dispatch override is append-only');
        END;
        CREATE TRIGGER budget_override_components_update
        BEFORE UPDATE ON budget_override_reservation_components
        BEGIN
          SELECT RAISE(ABORT, 'Budget override reservation component is immutable');
        END;
        CREATE TRIGGER budget_override_components_delete
        BEFORE DELETE ON budget_override_reservation_components
        BEGIN
          SELECT RAISE(ABORT, 'Budget override reservation component is append-only');
        END;
        CREATE TRIGGER budget_override_component_adjustments_update
        BEFORE UPDATE ON budget_override_component_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget override component adjustment is immutable');
        END;
        CREATE TRIGGER budget_override_component_adjustments_delete
        BEFORE DELETE ON budget_override_component_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget override component adjustment is append-only');
        END;
        CREATE TRIGGER ask_expiry_schedule_static_update
        BEFORE UPDATE OF
          ask_uid, space_uid, raised_seq, expires_seconds, expires_nanos,
          expiry_behavior, default_option_key, schedule_sha256
        ON ask_expiry_schedule
        BEGIN
          SELECT RAISE(ABORT, 'Ask expiry schedule identity is immutable');
        END;
        CREATE TRIGGER ask_expiry_schedule_resolution_update
        BEFORE UPDATE OF resolved_seq ON ask_expiry_schedule
        WHEN OLD.resolved_seq IS NOT NULL OR NEW.resolved_seq IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Ask expiry schedule resolves exactly once');
        END;
        CREATE TRIGGER ask_expiry_schedule_delete
        BEFORE DELETE ON ask_expiry_schedule
        BEGIN
          SELECT RAISE(ABORT, 'Ask expiry schedule is append-only');
        END;
        CREATE TRIGGER budget_override_schema_state_update
        BEFORE UPDATE ON budget_override_schema_state
        BEGIN
          SELECT RAISE(ABORT, 'Budget override schema state is immutable');
        END;
        CREATE TRIGGER budget_override_schema_state_delete
        BEFORE DELETE ON budget_override_schema_state
        BEGIN
          SELECT RAISE(ABORT, 'Budget override schema state is append-only');
        END;
      `);
      const resolvedByAsk = new Map<string, {
        spaceUid: string;
        seq: bigint;
      }>();
      const ledger = database.query(
        "SELECT space_uid, seq, envelope FROM space_ledger ORDER BY space_uid, seq",
      ).all() as Array<{
        space_uid: string;
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
      }>;
      for (const row of ledger) {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored event envelope is invalid during v36 migration",
        );
        if (
          envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "askResolved"
        ) {
          const askUid = envelope.event.value.event.value.askUid;
          if (resolvedByAsk.has(askUid)) {
            throw new DurableLedgerInvariantError(
              "Ask has duplicate resolution events during v36 migration",
            );
          }
          resolvedByAsk.set(askUid, {
            spaceUid: row.space_uid,
            seq: decodeSequence(row.seq),
          });
        }
      }
      const asks = database.query(
        "SELECT message FROM asks ORDER BY ask_uid",
      ).all() as Array<{ message: SQLiteBlob }>;
      const insertExpiry = database.query(
        `INSERT INTO ask_expiry_schedule(
           ask_uid, space_uid, raised_seq, expires_seconds, expires_nanos,
           expiry_behavior, default_option_key, resolved_seq,
           schedule_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of asks) {
        const ask = decodeStoredCanonical(
          AskSchema,
          row.message,
          "stored Ask is invalid during v36 migration",
        );
        const timed = ask.timeoutMs !== undefined ||
          ask.expiresAt !== undefined;
        if (timed && (ask.timeoutMs === undefined || ask.expiresAt === undefined)) {
          throw new DurableLedgerInvariantError(
            "stored timed Ask is incomplete during v36 migration",
          );
        }
        if (ask.expiresAt !== undefined) {
          const resolved = resolvedByAsk.get(ask.askUid);
          if (
            (ask.state === AskState.PENDING) !== (resolved === undefined)
          ) {
            throw new DurableLedgerInvariantError(
              "stored Ask resolution coverage is invalid during v36 migration",
            );
          }
          insertExpiry.run(
            ask.askUid,
            ask.spaceUid,
            encodeSequence(ask.raisedSeq),
            Number(ask.expiresAt.seconds),
            ask.expiresAt.nanos,
            ask.expiryBehavior,
            ask.defaultOptionKey ?? null,
            resolved === undefined ? null : encodeSequence(resolved.seq),
            askExpiryScheduleDigest(ask),
          );
        }
        if (
          ask.resolution?.outcome.case === "answer" &&
          ask.resolution.outcome.value.detail.case === "budget" &&
          ask.resolution.outcome.value.detail.value.appliedAllowances.length >
            0
        ) {
          throw new DurableLedgerInvariantError(
            "pre-v36 Budget override history cannot be reconstructed",
          );
        }
      }
      database.exec("PRAGMA user_version = 36");
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v36 Budget override migration violates foreign keys",
        );
      }
      });
      migrateV36.immediate();
      version = 36;
    }
  }
  if (version === 36) {
    const alreadyV37 = database.query(
      `SELECT 1 FROM sqlite_master
       WHERE type = 'table'
         AND name = 'accounting_cap_sibling_suspensions'`,
    ).get() !== null;
    if (alreadyV37) {
      const requiredObjects = [
        ["table", "accounting_cap_sibling_suspension_sets"],
        ["table", "accounting_cap_sibling_suspension_finalizations"],
        ["index", "accounting_cap_suspensions_trigger"],
        ["index", "accounting_cap_suspensions_pending"],
        ["trigger", "accounting_cap_sibling_sets_update"],
        ["trigger", "accounting_cap_sibling_sets_delete"],
        ["trigger", "accounting_cap_sibling_suspensions_update"],
        ["trigger", "accounting_cap_sibling_suspensions_delete"],
        ["trigger", "accounting_cap_sibling_finalizations_update"],
        ["trigger", "accounting_cap_sibling_finalizations_delete"],
      ] as const;
      if (
        requiredObjects.some(([type, name]) =>
          database.query(
            "SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?",
          ).get(type, name) === null
        )
      ) {
        throw new DurableLedgerInvariantError(
          "schema v36 contains an incomplete future accounting suspension schema",
        );
      }
      database.exec("PRAGMA user_version = 37");
      version = 37;
    } else {
      const migrateV37 = database.transaction(() => {
      database.exec(`
        ALTER TABLE budget_consumed_lease_supersession_finalizations
          RENAME TO budget_consumed_lease_supersession_finalizations_v36;
        ALTER TABLE budget_consumed_lease_supersessions
          RENAME TO budget_consumed_lease_supersessions_v36;
        DROP INDEX execution_lease_interruptions_state;
        ALTER TABLE execution_lease_interruption_finalizations
          RENAME TO execution_lease_interruption_finalizations_v36;
        ALTER TABLE execution_lease_interruptions
          RENAME TO execution_lease_interruptions_v36;

        CREATE TABLE execution_lease_interruptions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL CHECK(prior_state IN (1, 2)),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(reason_ref IN (
            'turn_cancelled', 'dispatch_cancelled', 'autonomy_stopped',
            'grant_revoked', 'approval_client_revoked',
            'budget_cap_decreased', 'accounting_cap_exceeded',
            'lease_expired', 'wall_time_exceeded', 'host_shutdown'
          )),
          revoke_request_sha256 BLOB NOT NULL
            CHECK(length(revoke_request_sha256) = 32),
          revoke_request BLOB NOT NULL CHECK(length(revoke_request) > 0),
          worker_generation BLOB
            CHECK(worker_generation IS NULL OR length(worker_generation) = 8),
          force_at BLOB,
          interruption_sha256 BLOB
            CHECK(
              interruption_sha256 IS NULL
              OR length(interruption_sha256) = 32
            ),
          interruption BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          requesting_participant_uid TEXT
            REFERENCES participants(participant_uid),
          CHECK(
            (state = 5
              AND reason_ref IN ('lease_expired', 'wall_time_exceeded'))
            OR
            (state = 4
              AND reason_ref NOT IN ('lease_expired', 'wall_time_exceeded'))
          ),
          CHECK(
            (prior_state = 1
              AND worker_generation IS NULL
              AND force_at IS NULL
              AND interruption_sha256 IS NULL
              AND interruption IS NULL)
            OR
            (prior_state = 2
              AND length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
              AND length(force_at) > 0
              AND length(interruption_sha256) = 32
              AND length(interruption) > 0)
          )
        ) STRICT;
        CREATE INDEX execution_lease_interruptions_state
          ON execution_lease_interruptions(state, execution_lease_uid);
        INSERT INTO execution_lease_interruptions(
          execution_lease_uid, prior_state, state, reason_ref,
          revoke_request_sha256, revoke_request, worker_generation,
          force_at, interruption_sha256, interruption, requested_at,
          requesting_participant_uid
        )
        SELECT execution_lease_uid, prior_state, state, reason_ref,
          revoke_request_sha256, revoke_request, worker_generation,
          force_at, interruption_sha256, interruption, requested_at,
          requesting_participant_uid
        FROM execution_lease_interruptions_v36;

        CREATE TABLE execution_lease_interruption_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          cleanup_disposition INTEGER NOT NULL
            CHECK(cleanup_disposition IN (1, 2, 3)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0)
        ) STRICT;
        INSERT INTO execution_lease_interruption_finalizations(
          execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq,
          finalized_at
        )
        SELECT execution_lease_uid, cleanup_disposition, idempotency_key,
          request_sha256, request, response, committed_space_ledger_seq,
          finalized_at
        FROM execution_lease_interruption_finalizations_v36;
        DROP TABLE execution_lease_interruption_finalizations_v36;
        DROP TABLE execution_lease_interruptions_v36;

        CREATE TABLE budget_consumed_lease_supersessions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL,
          budget_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          invalidation_sha256 BLOB NOT NULL
            CHECK(length(invalidation_sha256) = 32),
          worker_generation BLOB NOT NULL
            CHECK(
              length(worker_generation) = 8
              AND worker_generation != zeroblob(8)
            ),
          interruption_sha256 BLOB NOT NULL
            CHECK(length(interruption_sha256) = 32),
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          supersession_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(supersession_sha256) = 32),
          FOREIGN KEY(
            execution_lease_uid, budget_uid, revision_count
          ) REFERENCES execution_lease_budget_invalidations(
            execution_lease_uid, budget_uid, revision_count
          ),
          FOREIGN KEY(execution_lease_uid)
            REFERENCES execution_lease_interruptions(execution_lease_uid),
          FOREIGN KEY(execution_lease_uid, worker_generation)
            REFERENCES execution_lease_worker_generations(
              execution_lease_uid, worker_generation
            )
        ) STRICT, WITHOUT ROWID;
        INSERT INTO budget_consumed_lease_supersessions
        SELECT * FROM budget_consumed_lease_supersessions_v36;

        CREATE TABLE budget_consumed_lease_supersession_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES budget_consumed_lease_supersessions(
              execution_lease_uid
            ),
          cleanup_disposition INTEGER NOT NULL
            CHECK(cleanup_disposition IN (1, 2, 3)),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL
            CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response_sha256 BLOB NOT NULL
            CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          worker_generation BLOB NOT NULL
            CHECK(length(worker_generation) = 8),
          interruption_sha256 BLOB NOT NULL
            CHECK(length(interruption_sha256) = 32),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0),
          finalization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(finalization_sha256) = 32)
        ) STRICT;
        INSERT INTO budget_consumed_lease_supersession_finalizations
        SELECT * FROM
          budget_consumed_lease_supersession_finalizations_v36;
        DROP TABLE budget_consumed_lease_supersession_finalizations_v36;
        DROP TABLE budget_consumed_lease_supersessions_v36;
        CREATE TRIGGER budget_consumed_lease_supersession_update
        BEFORE UPDATE ON budget_consumed_lease_supersessions
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession is immutable'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_delete
        BEFORE DELETE ON budget_consumed_lease_supersessions
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget consumed-lease supersession is append-only'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_finalization_update
        BEFORE UPDATE ON budget_consumed_lease_supersession_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget supersession finalization is immutable'
          );
        END;
        CREATE TRIGGER budget_consumed_lease_supersession_finalization_delete
        BEFORE DELETE ON budget_consumed_lease_supersession_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'Budget supersession finalization is append-only'
          );
        END;

        CREATE TABLE accounting_cap_sibling_suspension_sets (
          trigger_execution_lease_uid TEXT NOT NULL,
          trigger_idempotency_key TEXT NOT NULL
            CHECK(length(trigger_idempotency_key) > 0),
          trigger_response_sha256 BLOB NOT NULL
            CHECK(length(trigger_response_sha256) = 32),
          sibling_count INTEGER NOT NULL CHECK(sibling_count >= 0),
          suspension_set_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(suspension_set_sha256) = 32),
          PRIMARY KEY(
            trigger_execution_lease_uid, trigger_idempotency_key
          ),
          FOREIGN KEY(
            trigger_execution_lease_uid, trigger_idempotency_key
          ) REFERENCES execution_lease_usage_reports(
            execution_lease_uid, idempotency_key
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE accounting_cap_sibling_suspensions (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          trigger_execution_lease_uid TEXT NOT NULL,
          trigger_idempotency_key TEXT NOT NULL
            CHECK(length(trigger_idempotency_key) > 0),
          trigger_turn_uid TEXT NOT NULL,
          trigger_revision_count INTEGER NOT NULL
            CHECK(trigger_revision_count BETWEEN 1 AND 4294967295),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          prior_lease_state INTEGER NOT NULL CHECK(prior_lease_state IN (1, 2)),
          worker_generation BLOB,
          interruption_sha256 BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          suspension_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(suspension_sha256) = 32),
          FOREIGN KEY(
            trigger_execution_lease_uid, trigger_idempotency_key
          ) REFERENCES execution_lease_usage_reports(
            execution_lease_uid, idempotency_key
          ),
          FOREIGN KEY(trigger_turn_uid, trigger_revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          CHECK(
            (prior_lease_state = 1
              AND worker_generation IS NULL
              AND interruption_sha256 IS NULL)
            OR
            (prior_lease_state = 2
              AND length(worker_generation) = 8
              AND length(interruption_sha256) = 32)
          )
        ) STRICT;
        CREATE INDEX accounting_cap_suspensions_trigger
          ON accounting_cap_sibling_suspensions(
            trigger_execution_lease_uid, trigger_idempotency_key,
            execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_pending
          ON accounting_cap_sibling_suspensions(
            prior_lease_state, execution_lease_uid
          );

        CREATE TABLE accounting_cap_sibling_suspension_finalizations (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES accounting_cap_sibling_suspensions(
              execution_lease_uid
            ),
          cleanup_disposition INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          worker_generation BLOB NOT NULL CHECK(length(worker_generation) = 8),
          interruption_sha256 BLOB NOT NULL
            CHECK(length(interruption_sha256) = 32),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0),
          finalization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(finalization_sha256) = 32)
        ) STRICT;

        CREATE TRIGGER accounting_cap_sibling_sets_update
        BEFORE UPDATE ON accounting_cap_sibling_suspension_sets
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension set is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_sets_delete
        BEFORE DELETE ON accounting_cap_sibling_suspension_sets
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension set is append-only'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_suspensions_update
        BEFORE UPDATE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_suspensions_delete
        BEFORE DELETE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is append-only'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_finalizations_update
        BEFORE UPDATE ON accounting_cap_sibling_suspension_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling finalization is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_finalizations_delete
        BEFORE DELETE ON accounting_cap_sibling_suspension_finalizations
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling finalization is append-only'
          );
        END;

        PRAGMA user_version = 37;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v37 accounting suspension migration violates foreign keys",
        );
      }
      });
      migrateV37.immediate();
      version = 37;
    }
  }
  if (version === 37) {
    const migrateV38 = database.transaction(() => {
      const hasColumn = (table: string, column: string): boolean =>
        database.query(
          `SELECT 1 AS present FROM pragma_table_info(?) WHERE name = ?`,
        ).get(table, column) !== null;
      const addSignedColumn = (
        table: string,
        column: string,
      ): void => {
        if (!hasColumn(table, column)) {
          database.exec(
            `ALTER TABLE ${table}
             ADD COLUMN ${column} INTEGER NOT NULL
               DEFAULT 0 CHECK(${column} IN (0, 1))`,
          );
        }
      };
      addSignedColumn(
        "usage_accounting_entries",
        "prompt_token_delta_negative",
      );
      addSignedColumn(
        "usage_accounting_entries",
        "completion_token_delta_negative",
      );
      addSignedColumn(
        "usage_accounting_entries",
        "cached_prompt_token_delta_negative",
      );
      addSignedColumn("usage_accounting_entries", "cost_delta_negative");
      addSignedColumn("budget_charge_entries", "token_delta_negative");
      addSignedColumn("budget_charge_entries", "cost_delta_negative");
      addSignedColumn(
        "dispatch_aggregate_charge_entries",
        "amount_delta_negative",
      );
      database.exec(`
        CREATE TABLE IF NOT EXISTS provider_usage_reconciliations (
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          base_revision_count INTEGER NOT NULL
            CHECK(base_revision_count BETWEEN 1 AND 4294967294),
          revision_count INTEGER NOT NULL
            CHECK(revision_count = base_revision_count + 1),
          provider_turn_binding_sha256 BLOB NOT NULL
            CHECK(length(provider_turn_binding_sha256) = 32),
          validator_ref TEXT NOT NULL CHECK(length(validator_ref) > 0),
          evidence_schema_sha256 BLOB NOT NULL
            CHECK(length(evidence_schema_sha256) = 32),
          evidence_sha256 BLOB NOT NULL
            CHECK(length(evidence_sha256) = 32),
          normalized_request_sha256 BLOB NOT NULL
            CHECK(length(normalized_request_sha256) = 32),
          normalized_request BLOB NOT NULL
            CHECK(length(normalized_request) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          occurred_at BLOB NOT NULL CHECK(length(occurred_at) > 0),
          accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
          reconciliation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(reconciliation_sha256) = 32),
          PRIMARY KEY(turn_uid, idempotency_key),
          UNIQUE(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, base_revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS usage_reconciliation_adjustments (
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          prompt_token_delta BLOB NOT NULL CHECK(length(prompt_token_delta) = 9),
          completion_token_delta BLOB NOT NULL
            CHECK(length(completion_token_delta) = 9),
          cached_prompt_token_delta BLOB NOT NULL
            CHECK(length(cached_prompt_token_delta) = 9),
          cost_currency_ref TEXT NOT NULL CHECK(length(cost_currency_ref) = 3),
          cost_delta_micros BLOB NOT NULL CHECK(length(cost_delta_micros) = 9),
          adjustment_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(adjustment_sha256) = 32),
          PRIMARY KEY(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES provider_usage_reconciliations(
              turn_uid, revision_count
            )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS budget_reconciliation_adjustments (
          budget_uid TEXT NOT NULL,
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          source_revision_count INTEGER NOT NULL,
          execution_lease_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          token_delta BLOB NOT NULL CHECK(length(token_delta) = 9),
          cost_currency_ref TEXT NOT NULL CHECK(length(cost_currency_ref) = 3),
          cost_delta_micros BLOB NOT NULL CHECK(length(cost_delta_micros) = 9),
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          adjustment_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(adjustment_sha256) = 32),
          PRIMARY KEY(budget_uid, turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES provider_usage_reconciliations(
              turn_uid, revision_count
            ),
          FOREIGN KEY(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          ) REFERENCES execution_lease_budget_bindings(
            execution_lease_uid, budget_uid, turn_uid,
            budget_revision_count, window_key, reservation_sha256
          )
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS dispatch_aggregate_reconciliation_adjustments (
          dispatch_uid TEXT NOT NULL,
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          execution_lease_uid TEXT NOT NULL,
          aggregate_reservation_sha256 BLOB NOT NULL
            CHECK(length(aggregate_reservation_sha256) = 32),
          allocation_sha256 BLOB NOT NULL CHECK(length(allocation_sha256) = 32),
          lease_binding_sha256 BLOB NOT NULL
            CHECK(length(lease_binding_sha256) = 32),
          amount_delta BLOB NOT NULL CHECK(length(amount_delta) = 9),
          adjustment_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(adjustment_sha256) = 32),
          PRIMARY KEY(dispatch_uid, limit_kind, turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES provider_usage_reconciliations(
              turn_uid, revision_count
            ),
          FOREIGN KEY(
            execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            lease_binding_sha256
          ) REFERENCES execution_lease_aggregate_bindings(
            execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            binding_sha256
          )
        ) STRICT, WITHOUT ROWID;

        DROP TRIGGER IF EXISTS budget_charge_snapshot_insert;
        CREATE TRIGGER budget_charge_snapshot_insert
        BEFORE INSERT ON budget_charge_entries
        WHEN NEW.change_seq IS NULL
          OR NEW.change_seq > (
            SELECT last_change_seq FROM budget_accounting_state
            WHERE singleton = 1
          )
          OR (
            NOT EXISTS (
              SELECT 1 FROM provider_usage_reconciliations
              WHERE turn_uid = NEW.turn_uid
                AND revision_count = NEW.revision_count
            )
            AND (
              NEW.change_seq < (
                SELECT created_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid
                  AND turn_uid = NEW.turn_uid
              )
              OR NEW.change_seq > COALESCE(
                (
                  SELECT released_change_seq FROM budget_reservations
                  WHERE budget_uid = NEW.budget_uid
                    AND turn_uid = NEW.turn_uid
                ),
                NEW.change_seq
              )
            )
          )
        BEGIN
          SELECT RAISE(
            ABORT, 'missing Budget charge snapshot sequence'
          );
        END;

        DROP TRIGGER IF EXISTS provider_usage_reconciliations_update;
        CREATE TRIGGER provider_usage_reconciliations_update
        BEFORE UPDATE ON provider_usage_reconciliations
        BEGIN
          SELECT RAISE(ABORT, 'provider usage reconciliation is immutable');
        END;
        DROP TRIGGER IF EXISTS provider_usage_reconciliations_delete;
        CREATE TRIGGER provider_usage_reconciliations_delete
        BEFORE DELETE ON provider_usage_reconciliations
        BEGIN
          SELECT RAISE(ABORT, 'provider usage reconciliation is append-only');
        END;
        DROP TRIGGER IF EXISTS usage_reconciliation_adjustments_update;
        CREATE TRIGGER usage_reconciliation_adjustments_update
        BEFORE UPDATE ON usage_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'usage reconciliation adjustment is immutable');
        END;
        DROP TRIGGER IF EXISTS usage_reconciliation_adjustments_delete;
        CREATE TRIGGER usage_reconciliation_adjustments_delete
        BEFORE DELETE ON usage_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'usage reconciliation adjustment is append-only');
        END;
        DROP TRIGGER IF EXISTS budget_reconciliation_adjustments_update;
        CREATE TRIGGER budget_reconciliation_adjustments_update
        BEFORE UPDATE ON budget_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget reconciliation adjustment is immutable');
        END;
        DROP TRIGGER IF EXISTS budget_reconciliation_adjustments_delete;
        CREATE TRIGGER budget_reconciliation_adjustments_delete
        BEFORE DELETE ON budget_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Budget reconciliation adjustment is append-only');
        END;
        DROP TRIGGER IF EXISTS dispatch_reconciliation_adjustments_update;
        CREATE TRIGGER dispatch_reconciliation_adjustments_update
        BEFORE UPDATE ON dispatch_aggregate_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Dispatch reconciliation adjustment is immutable');
        END;
        DROP TRIGGER IF EXISTS dispatch_reconciliation_adjustments_delete;
        CREATE TRIGGER dispatch_reconciliation_adjustments_delete
        BEFORE DELETE ON dispatch_aggregate_reconciliation_adjustments
        BEGIN
          SELECT RAISE(ABORT, 'Dispatch reconciliation adjustment is append-only');
        END;

        PRAGMA user_version = 38;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v38 provider reconciliation migration violates foreign keys",
        );
      }
    });
    migrateV38.immediate();
    version = 38;
  }
  if (version < 39) {
    const migrateV39 = database.transaction(() => {
      const legacyLeases = database.query(
        "SELECT execution_lease_uid, message FROM execution_leases ORDER BY execution_lease_uid",
      ).all() as Array<{
        execution_lease_uid: string;
        message: SQLiteBlob;
      }>;
      for (const row of legacyLeases) {
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          row.message,
          "stored ExecutionLease is invalid during v39 migration",
        );
        if (
          lease.autonomySessionUid !== undefined ||
          lease.autonomyEnvelopeSha256 !== undefined ||
          lease.missionDigestSha256 !== undefined
        ) {
          throw new DurableLedgerInvariantError(
            "schema v39 cannot fabricate authority for a legacy autonomy-tagged lease",
          );
        }
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS execution_lease_autonomy_authority (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          autonomy_session_uid TEXT NOT NULL,
          approval_ask_uid TEXT NOT NULL,
          checked_at BLOB NOT NULL,
          evaluation_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluation_revision_sha256) = 32),
          session_message BLOB NOT NULL,
          session_sha256 BLOB NOT NULL CHECK(length(session_sha256) = 32),
          envelope_sha256 BLOB NOT NULL CHECK(length(envelope_sha256) = 32),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          binding_sha256 BLOB NOT NULL CHECK(length(binding_sha256) = 32)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS execution_lease_autonomy_grants (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_lease_autonomy_authority(execution_lease_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          grant_uid TEXT NOT NULL,
          message BLOB NOT NULL,
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          PRIMARY KEY(execution_lease_uid, ordinal),
          UNIQUE(execution_lease_uid, grant_uid)
        ) STRICT, WITHOUT ROWID;

        CREATE TRIGGER IF NOT EXISTS execution_lease_autonomy_authority_update
        BEFORE UPDATE ON execution_lease_autonomy_authority
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease autonomy authority is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS execution_lease_autonomy_authority_delete
        BEFORE DELETE ON execution_lease_autonomy_authority
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease autonomy authority is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS execution_lease_autonomy_grants_update
        BEFORE UPDATE ON execution_lease_autonomy_grants
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease autonomy Grant is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS execution_lease_autonomy_grants_delete
        BEFORE DELETE ON execution_lease_autonomy_grants
        BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease autonomy Grant is append-only');
        END;

        PRAGMA user_version = 39;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v39 autonomy authority migration violates foreign keys",
        );
      }
    });
    migrateV39.immediate();
    version = 39;
  }
  if (version < 40) {
    const migrateV40 = database.transaction(() => {
      const unsafeLegacy = database.query(
        `SELECT 1
         FROM execution_leases l
         JOIN execution_lease_autonomy_authority a
           ON a.execution_lease_uid = l.execution_lease_uid
         WHERE l.state IN (?, ?)
         LIMIT 1`,
      ).get(ExecutionLeaseState.ISSUED, ExecutionLeaseState.CONSUMED);
      if (unsafeLegacy !== null) {
        throw new DurableLedgerInvariantError(
          "schema v40 cannot grandfather live autonomy authority without atomic Ask truth",
        );
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS grant_audit_heads (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          host_uid TEXT NOT NULL UNIQUE,
          last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS grant_audit_records (
          seq BLOB PRIMARY KEY CHECK(length(seq) = 8),
          envelope BLOB NOT NULL,
          actor_principal_uid TEXT,
          envelope_sha256 BLOB NOT NULL CHECK(length(envelope_sha256) = 32)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS grants (
          grant_uid TEXT PRIMARY KEY,
          message BLOB NOT NULL,
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          created_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq),
          capability TEXT NOT NULL,
          principal_uid TEXT NOT NULL,
          participant_uid TEXT,
          decision INTEGER NOT NULL,
          level INTEGER NOT NULL,
          expires_seconds INTEGER,
          expires_nanos INTEGER,
          revoked INTEGER NOT NULL CHECK(revoked IN (0, 1))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS grants_live_lookup
          ON grants(principal_uid, participant_uid, capability, decision, level, grant_uid);
        CREATE TABLE IF NOT EXISTS grant_versions (
          grant_uid TEXT NOT NULL REFERENCES grants(grant_uid),
          valid_from_audit_seq BLOB NOT NULL REFERENCES grant_audit_records(seq),
          valid_to_audit_seq BLOB REFERENCES grant_audit_records(seq),
          message BLOB NOT NULL,
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          PRIMARY KEY(grant_uid, valid_from_audit_seq)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS autonomy_sessions (
          autonomy_session_uid TEXT PRIMARY KEY,
          approval_ask_uid TEXT NOT NULL UNIQUE REFERENCES asks(ask_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          delegate_principal_uid TEXT NOT NULL,
          delegate_participant_uid TEXT NOT NULL,
          state INTEGER NOT NULL,
          expires_seconds INTEGER NOT NULL,
          expires_nanos INTEGER NOT NULL,
          message BLOB NOT NULL,
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          immutable_start_sha256 BLOB NOT NULL CHECK(length(immutable_start_sha256) = 32),
          started_audit_seq BLOB NOT NULL REFERENCES grant_audit_records(seq),
          ended_audit_seq BLOB REFERENCES grant_audit_records(seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS autonomy_sessions_expiry
          ON autonomy_sessions(state, expires_seconds, expires_nanos);
        CREATE TABLE IF NOT EXISTS autonomy_session_versions (
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_sessions(autonomy_session_uid),
          valid_from_audit_seq BLOB NOT NULL REFERENCES grant_audit_records(seq),
          valid_to_audit_seq BLOB REFERENCES grant_audit_records(seq),
          message BLOB NOT NULL,
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          PRIMARY KEY(autonomy_session_uid, valid_from_audit_seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS autonomy_session_grants (
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_sessions(autonomy_session_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          grant_uid TEXT NOT NULL REFERENCES grants(grant_uid),
          source_kind INTEGER NOT NULL CHECK(source_kind IN (1, 2)),
          approval_grant_sha256 BLOB NOT NULL CHECK(length(approval_grant_sha256) = 32),
          PRIMARY KEY(autonomy_session_uid, ordinal),
          UNIQUE(autonomy_session_uid, grant_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE UNIQUE INDEX IF NOT EXISTS one_session_created_grant
          ON autonomy_session_grants(grant_uid)
          WHERE source_kind = 2;

        CREATE TABLE IF NOT EXISTS autonomy_ask_approvals (
          ask_uid TEXT PRIMARY KEY REFERENCES asks(ask_uid),
          autonomy_session_uid TEXT NOT NULL UNIQUE
            REFERENCES autonomy_sessions(autonomy_session_uid),
          space_uid TEXT NOT NULL,
          resolved_seq BLOB NOT NULL,
          selected_option_key TEXT NOT NULL,
          ask_sha256 BLOB NOT NULL CHECK(length(ask_sha256) = 32),
          variant_sha256 BLOB NOT NULL CHECK(length(variant_sha256) = 32),
          subject_sha256 BLOB NOT NULL CHECK(length(subject_sha256) = 32),
          approval_digest_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(approval_digest_sha256) = 32),
          security_revision_sha256 BLOB NOT NULL
            CHECK(length(security_revision_sha256) = 32),
          evaluation_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluation_revision_sha256) = 32),
          authorization_method_ref TEXT NOT NULL,
          session_started_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq),
          prompt_resolved_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq),
          decision_sha256 BLOB NOT NULL CHECK(length(decision_sha256) = 32),
          FOREIGN KEY(space_uid, resolved_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS autonomy_answer_results (
          principal_uid TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request_identity_sha256 BLOB NOT NULL
            CHECK(length(request_identity_sha256) = 32),
          result BLOB NOT NULL,
          ask_uid TEXT NOT NULL REFERENCES asks(ask_uid),
          PRIMARY KEY(principal_uid, idempotency_key)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS autonomy_answer_deliveries (
          ask_uid TEXT PRIMARY KEY REFERENCES asks(ask_uid),
          autonomy_session_uid TEXT
            REFERENCES autonomy_sessions(autonomy_session_uid),
          committed_mode INTEGER NOT NULL,
          queued_at BLOB NOT NULL,
          delivery_sha256 BLOB NOT NULL CHECK(length(delivery_sha256) = 32),
          delivered_at BLOB
        ) STRICT;

        CREATE TRIGGER IF NOT EXISTS grant_audit_records_update
        BEFORE UPDATE ON grant_audit_records BEGIN
          SELECT RAISE(ABORT, 'Grant audit record is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_records_delete
        BEFORE DELETE ON grant_audit_records BEGIN
          SELECT RAISE(ABORT, 'Grant audit stream is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_ask_approvals_update
        BEFORE UPDATE ON autonomy_ask_approvals BEGIN
          SELECT RAISE(ABORT, 'Autonomy approval is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_ask_approvals_delete
        BEFORE DELETE ON autonomy_ask_approvals BEGIN
          SELECT RAISE(ABORT, 'Autonomy approval is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_grants_update
        BEFORE UPDATE ON autonomy_session_grants BEGIN
          SELECT RAISE(ABORT, 'Autonomy session Grant binding is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_grants_delete
        BEFORE DELETE ON autonomy_session_grants BEGIN
          SELECT RAISE(ABORT, 'Autonomy session Grant binding is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_answer_results_update
        BEFORE UPDATE ON autonomy_answer_results BEGIN
          SELECT RAISE(ABORT, 'Autonomy AnswerAsk result is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_answer_results_delete
        BEFORE DELETE ON autonomy_answer_results BEGIN
          SELECT RAISE(ABORT, 'Autonomy AnswerAsk result is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_answer_deliveries_delete
        BEFORE DELETE ON autonomy_answer_deliveries BEGIN
          SELECT RAISE(ABORT, 'Autonomy answer delivery is append-only');
        END;

        PRAGMA user_version = 40;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v40 autonomy approval migration violates foreign keys",
        );
      }
    });
    migrateV40.immediate();
    version = 40;
  }
  if (version < 41) {
    const migrateV41 = database.transaction(() => {
      const grantColumns = new Set(
        (database.query("PRAGMA table_info(grants)").all() as Array<{
          name: string;
        }>).map((column) => column.name),
      );
      if (!grantColumns.has("terminal_audit_seq")) {
        database.exec(
          "ALTER TABLE grants ADD COLUMN terminal_audit_seq BLOB REFERENCES grant_audit_records(seq)",
        );
      }
      if (!grantColumns.has("terminal_kind")) {
        database.exec(
          "ALTER TABLE grants ADD COLUMN terminal_kind INTEGER CHECK(terminal_kind IN (1, 2))",
        );
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS autonomy_session_liveness (
          autonomy_session_uid TEXT PRIMARY KEY
            REFERENCES autonomy_sessions(autonomy_session_uid),
          state INTEGER NOT NULL,
          last_activity_seconds INTEGER NOT NULL,
          last_activity_nanos INTEGER NOT NULL
            CHECK(last_activity_nanos BETWEEN 0 AND 999999999),
          effective_deadline_seconds INTEGER NOT NULL,
          effective_deadline_nanos INTEGER NOT NULL
            CHECK(effective_deadline_nanos BETWEEN 0 AND 999999999),
          ended_seconds INTEGER,
          ended_nanos INTEGER
            CHECK(ended_nanos IS NULL OR ended_nanos BETWEEN 0 AND 999999999),
          ended_by_principal_uid TEXT,
          current_message BLOB NOT NULL,
          current_message_sha256 BLOB NOT NULL
            CHECK(length(current_message_sha256) = 32),
          revision_count INTEGER NOT NULL CHECK(revision_count > 0),
          ended_audit_seq BLOB REFERENCES grant_audit_records(seq),
          CHECK(
            (ended_seconds IS NULL AND ended_nanos IS NULL) OR
            (ended_seconds IS NOT NULL AND ended_nanos IS NOT NULL)
          )
        ) STRICT;
        CREATE INDEX IF NOT EXISTS autonomy_session_liveness_due
          ON autonomy_session_liveness(
            state, effective_deadline_seconds, effective_deadline_nanos
          );
        CREATE TABLE IF NOT EXISTS autonomy_session_endings (
          autonomy_session_uid TEXT PRIMARY KEY
            REFERENCES autonomy_sessions(autonomy_session_uid),
          state INTEGER NOT NULL,
          reason_kind INTEGER NOT NULL CHECK(reason_kind IN (1, 2, 3)),
          cutoff_at BLOB NOT NULL,
          actor_principal_uid TEXT,
          actor_participant_uid TEXT,
          grant_count INTEGER NOT NULL CHECK(grant_count >= 0),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          lease_count INTEGER NOT NULL CHECK(lease_count >= 0),
          lease_set_sha256 BLOB NOT NULL CHECK(length(lease_set_sha256) = 32),
          terminal_session_sha256 BLOB NOT NULL
            CHECK(length(terminal_session_sha256) = 32),
          ended_audit_seq BLOB NOT NULL REFERENCES grant_audit_records(seq),
          ending_sha256 BLOB NOT NULL CHECK(length(ending_sha256) = 32)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS autonomy_session_grant_terminations (
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_session_endings(autonomy_session_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          grant_uid TEXT NOT NULL REFERENCES grants(grant_uid),
          terminal_kind INTEGER NOT NULL CHECK(terminal_kind IN (1, 2)),
          prior_message_sha256 BLOB NOT NULL CHECK(length(prior_message_sha256) = 32),
          terminal_message_sha256 BLOB NOT NULL CHECK(length(terminal_message_sha256) = 32),
          audit_seq BLOB NOT NULL REFERENCES grant_audit_records(seq),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(autonomy_session_uid, ordinal),
          UNIQUE(autonomy_session_uid, grant_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS autonomy_session_lease_invalidations (
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_session_endings(autonomy_session_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          execution_lease_uid TEXT NOT NULL UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL,
          terminal_state INTEGER NOT NULL,
          reason_ref TEXT NOT NULL,
          worker_generation BLOB,
          interruption_sha256 BLOB,
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(autonomy_session_uid, ordinal)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS autonomy_generation_teardowns (
          execution_lease_uid TEXT PRIMARY KEY
            REFERENCES execution_leases(execution_lease_uid),
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_session_endings(autonomy_session_uid),
          worker_generation BLOB NOT NULL CHECK(length(worker_generation) = 8),
          terminal_state INTEGER NOT NULL CHECK(terminal_state IN (4, 5)),
          ending_sha256 BLOB NOT NULL CHECK(length(ending_sha256) = 32),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          native_proof BLOB,
          observed_at BLOB,
          confirmed_at BLOB,
          receipt_sha256 BLOB,
          CHECK (
            (
              native_proof IS NULL AND observed_at IS NULL AND
              confirmed_at IS NULL AND receipt_sha256 IS NULL
            ) OR (
              native_proof IS NOT NULL AND observed_at IS NOT NULL AND
              confirmed_at IS NOT NULL AND receipt_sha256 IS NOT NULL AND
              length(receipt_sha256) = 32
            )
          )
        ) STRICT;
        CREATE TABLE IF NOT EXISTS autonomy_stop_results (
          principal_uid TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          response BLOB NOT NULL,
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_sessions(autonomy_session_uid),
          PRIMARY KEY(principal_uid, idempotency_key)
        ) STRICT, WITHOUT ROWID;
      `);
      const sessions = database.query(
        `SELECT autonomy_session_uid, message, message_sha256
         FROM autonomy_sessions ORDER BY autonomy_session_uid`,
      ).all() as Array<{
        autonomy_session_uid: string;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
      }>;
      const insert = database.query(
        `INSERT OR IGNORE INTO autonomy_session_liveness(
           autonomy_session_uid, state,
           last_activity_seconds, last_activity_nanos,
           effective_deadline_seconds, effective_deadline_nanos,
           ended_seconds, ended_nanos, ended_by_principal_uid,
           current_message, current_message_sha256, revision_count,
           ended_audit_seq
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1, NULL)`,
      );
      for (const row of sessions) {
        const session = decodeStoredCanonical(
          AutonomySessionSchema,
          row.message,
          "schema v41 AutonomySession start is invalid",
        );
        if (
          session.state !== AutonomyState.ACTIVE ||
          session.lastActivityAt === undefined ||
          session.endedAt !== undefined ||
          session.endedByPrincipalUid !== undefined ||
          !bytesEqual(row.message_sha256, sha256(row.message))
        ) {
          throw new DurableLedgerInvariantError(
            "schema v41 cannot infer mutable liveness from a non-start session",
          );
        }
        const deadline = autonomySessionEffectiveDeadline(session);
        insert.run(
          row.autonomy_session_uid,
          session.state,
          Number(session.lastActivityAt.seconds),
          session.lastActivityAt.nanos,
          Number(deadline.seconds),
          deadline.nanos,
          row.message,
          row.message_sha256,
        );
      }
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS autonomy_sessions_update
        BEFORE UPDATE ON autonomy_sessions BEGIN
          SELECT RAISE(ABORT, 'Autonomy session start authority is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_sessions_delete
        BEFORE DELETE ON autonomy_sessions BEGIN
          SELECT RAISE(ABORT, 'Autonomy session start authority is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_liveness_delete
        BEFORE DELETE ON autonomy_session_liveness BEGIN
          SELECT RAISE(ABORT, 'Autonomy session liveness is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_liveness_update
        BEFORE UPDATE ON autonomy_session_liveness
        WHEN NOT (
          OLD.state = 1 AND NEW.state IN (3, 4) AND
          NEW.last_activity_seconds = OLD.last_activity_seconds AND
          NEW.last_activity_nanos = OLD.last_activity_nanos AND
          NEW.effective_deadline_seconds = OLD.effective_deadline_seconds AND
          NEW.effective_deadline_nanos = OLD.effective_deadline_nanos AND
          OLD.ended_seconds IS NULL AND NEW.ended_seconds IS NOT NULL AND
          OLD.ended_nanos IS NULL AND NEW.ended_nanos IS NOT NULL AND
          NEW.revision_count = OLD.revision_count + 1 AND
          OLD.ended_audit_seq IS NULL AND NEW.ended_audit_seq IS NOT NULL
        ) BEGIN
          SELECT RAISE(ABORT, 'Autonomy session liveness transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_versions_update
        BEFORE UPDATE ON grant_versions
        WHEN NOT (
          OLD.valid_to_audit_seq IS NULL AND
          NEW.valid_to_audit_seq IS NOT NULL AND
          NEW.grant_uid = OLD.grant_uid AND
          NEW.valid_from_audit_seq = OLD.valid_from_audit_seq AND
          NEW.message = OLD.message AND
          NEW.message_sha256 = OLD.message_sha256
        ) BEGIN
          SELECT RAISE(ABORT, 'Grant version transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_versions_delete
        BEFORE DELETE ON grant_versions BEGIN
          SELECT RAISE(ABORT, 'Grant version history is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_versions_update
        BEFORE UPDATE ON autonomy_session_versions
        WHEN NOT (
          OLD.valid_to_audit_seq IS NULL AND
          NEW.valid_to_audit_seq IS NOT NULL AND
          NEW.autonomy_session_uid = OLD.autonomy_session_uid AND
          NEW.valid_from_audit_seq = OLD.valid_from_audit_seq AND
          NEW.message = OLD.message AND
          NEW.message_sha256 = OLD.message_sha256
        ) BEGIN
          SELECT RAISE(ABORT, 'Autonomy session version transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_versions_delete
        BEFORE DELETE ON autonomy_session_versions BEGIN
          SELECT RAISE(ABORT, 'Autonomy session version history is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grants_delete
        BEFORE DELETE ON grants BEGIN
          SELECT RAISE(ABORT, 'Grant history is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grants_update
        BEFORE UPDATE ON grants
        WHEN NOT (
          OLD.terminal_audit_seq IS NULL AND
          OLD.terminal_kind IS NULL AND
          NEW.terminal_audit_seq IS NOT NULL AND
          NEW.terminal_kind IN (1, 2) AND
          NEW.grant_uid = OLD.grant_uid AND
          NEW.created_audit_seq = OLD.created_audit_seq AND
          NEW.capability = OLD.capability AND
          NEW.principal_uid = OLD.principal_uid AND
          NEW.participant_uid IS OLD.participant_uid AND
          NEW.decision = OLD.decision AND
          NEW.level = OLD.level AND
          NEW.expires_seconds IS OLD.expires_seconds AND
          NEW.expires_nanos IS OLD.expires_nanos AND
          (
            (NEW.terminal_kind = 1 AND OLD.revoked = 0 AND NEW.revoked = 1) OR
            (NEW.terminal_kind = 2 AND OLD.revoked = NEW.revoked)
          )
        ) BEGIN
          SELECT RAISE(ABORT, 'Grant terminal transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_endings_update
        BEFORE UPDATE ON autonomy_session_endings BEGIN
          SELECT RAISE(ABORT, 'Autonomy session ending is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_endings_delete
        BEFORE DELETE ON autonomy_session_endings BEGIN
          SELECT RAISE(ABORT, 'Autonomy session ending is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_grant_terminations_update
        BEFORE UPDATE ON autonomy_session_grant_terminations BEGIN
          SELECT RAISE(ABORT, 'Autonomy Grant termination is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_grant_terminations_delete
        BEFORE DELETE ON autonomy_session_grant_terminations BEGIN
          SELECT RAISE(ABORT, 'Autonomy Grant termination is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_lease_invalidations_update
        BEFORE UPDATE ON autonomy_session_lease_invalidations BEGIN
          SELECT RAISE(ABORT, 'Autonomy lease invalidation is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_lease_invalidations_delete
        BEFORE DELETE ON autonomy_session_lease_invalidations BEGIN
          SELECT RAISE(ABORT, 'Autonomy lease invalidation is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_generation_teardowns_delete
        BEFORE DELETE ON autonomy_generation_teardowns BEGIN
          SELECT RAISE(ABORT, 'Autonomy generation teardown is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_generation_teardowns_update
        BEFORE UPDATE ON autonomy_generation_teardowns
        WHEN NOT (
          OLD.native_proof IS NULL AND OLD.observed_at IS NULL AND
          OLD.confirmed_at IS NULL AND OLD.receipt_sha256 IS NULL AND
          NEW.native_proof IS NOT NULL AND NEW.observed_at IS NOT NULL AND
          NEW.confirmed_at IS NOT NULL AND NEW.receipt_sha256 IS NOT NULL AND
          NEW.execution_lease_uid = OLD.execution_lease_uid AND
          NEW.autonomy_session_uid = OLD.autonomy_session_uid AND
          NEW.worker_generation = OLD.worker_generation AND
          NEW.terminal_state = OLD.terminal_state AND
          NEW.ending_sha256 = OLD.ending_sha256 AND
          NEW.request_sha256 = OLD.request_sha256
        ) BEGIN
          SELECT RAISE(ABORT, 'Autonomy generation teardown transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_stop_results_update
        BEFORE UPDATE ON autonomy_stop_results BEGIN
          SELECT RAISE(ABORT, 'Autonomy Stop result is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_stop_results_delete
        BEFORE DELETE ON autonomy_stop_results BEGIN
          SELECT RAISE(ABORT, 'Autonomy Stop result is append-only');
        END;
        PRAGMA user_version = 41;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v41 autonomy liveness migration violates foreign keys",
        );
      }
    });
    migrateV41.immediate();
    version = 41;
  }
  if (version < 42) {
    const migrateV42 = database.transaction(() => {
      const legacyActivity = database.query(
        `SELECT 1 AS present
         FROM execution_lease_autonomy_authority AS authority
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid = authority.execution_lease_uid
         WHERE lease.consumed_at IS NOT NULL
            OR EXISTS (
              SELECT 1 FROM agent_turn_progress AS progress
              WHERE progress.execution_lease_uid =
                      lease.execution_lease_uid
            )
            OR EXISTS (
              SELECT 1 FROM execution_lease_usage_reports AS report
              WHERE report.execution_lease_uid =
                      lease.execution_lease_uid
                AND report.settlement_after_revocation = 0
            )
            OR EXISTS (
              SELECT 1 FROM execution_lease_completions AS completion
              WHERE completion.execution_lease_uid =
                      lease.execution_lease_uid
            )
         LIMIT 1`,
      ).get() as { present: number } | null;
      if (legacyActivity !== null) {
        throw new DurableLedgerInvariantError(
          "schema v42 refuses to fabricate ordering for legacy autonomy activity",
        );
      }
      const addColumn = (
        table: string,
        column: string,
        definition: string,
      ): void => {
        const present = (database.query(
          `PRAGMA table_info(${table})`,
        ).all() as Array<{ name: string }>).some((row) =>
          row.name === column
        );
        if (!present) {
          database.exec(
            `ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`,
          );
        }
      };
      addColumn(
        "autonomy_session_liveness",
        "current_audit_seq",
        "BLOB REFERENCES grant_audit_records(seq)",
      );
      for (
        const table of [
          "execution_leases",
          "agent_turn_progress",
          "execution_lease_usage_reports",
          "execution_lease_completions",
        ]
      ) {
        addColumn(
          table,
          "autonomy_activity_required",
          "INTEGER NOT NULL DEFAULT 0 CHECK(autonomy_activity_required IN (0, 1))",
        );
        addColumn(
          table,
          "autonomy_activity_audit_seq",
          "BLOB REFERENCES grant_audit_records(seq)",
        );
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS autonomy_session_activities (
          audit_seq BLOB PRIMARY KEY
            REFERENCES grant_audit_records(seq),
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_sessions(autonomy_session_uid),
          revision_count INTEGER NOT NULL CHECK(revision_count > 1),
          kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 4),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          source_seq BLOB NOT NULL CHECK(length(source_seq) = 8),
          source_sha256 BLOB NOT NULL CHECK(length(source_sha256) = 32),
          accepted_at BLOB NOT NULL,
          prior_message_sha256 BLOB NOT NULL
            CHECK(length(prior_message_sha256) = 32),
          current_message_sha256 BLOB NOT NULL
            CHECK(length(current_message_sha256) = 32),
          effective_deadline_seconds INTEGER NOT NULL,
          effective_deadline_nanos INTEGER NOT NULL
            CHECK(effective_deadline_nanos BETWEEN 0 AND 999999999),
          refreshed INTEGER NOT NULL CHECK(refreshed IN (0, 1)),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          UNIQUE(autonomy_session_uid, revision_count),
          UNIQUE(execution_lease_uid, kind, source_seq)
        ) STRICT, WITHOUT ROWID;

        DROP TRIGGER autonomy_session_liveness_update;
        UPDATE autonomy_session_liveness
        SET current_audit_seq = (
          SELECT version.valid_from_audit_seq
          FROM autonomy_session_versions AS version
          WHERE version.autonomy_session_uid =
                  autonomy_session_liveness.autonomy_session_uid
          ORDER BY version.valid_from_audit_seq DESC
          LIMIT 1
        );
        UPDATE autonomy_session_liveness
        SET current_audit_seq = (
          SELECT start.started_audit_seq
          FROM autonomy_sessions AS start
          WHERE start.autonomy_session_uid =
                  autonomy_session_liveness.autonomy_session_uid
        )
        WHERE current_audit_seq IS NULL;
      `);
      const missingCurrent = database.query(
        `SELECT autonomy_session_uid
         FROM autonomy_session_liveness
         WHERE current_audit_seq IS NULL
         LIMIT 1`,
      ).get() as { autonomy_session_uid: string } | null;
      if (missingCurrent !== null) {
        throw new DurableLedgerInvariantError(
          "schema v42 cannot bind AutonomySession liveness to an open version",
        );
      }
      database.exec(`
        CREATE TRIGGER autonomy_session_liveness_update
        BEFORE UPDATE ON autonomy_session_liveness
        WHEN NOT (
          OLD.state = 1 AND NEW.state = 1 AND
          (
            NEW.last_activity_seconds > OLD.last_activity_seconds OR
            (
              NEW.last_activity_seconds = OLD.last_activity_seconds AND
              NEW.last_activity_nanos >= OLD.last_activity_nanos
            )
          ) AND
          (
            NEW.effective_deadline_seconds > OLD.effective_deadline_seconds OR
            (
              NEW.effective_deadline_seconds = OLD.effective_deadline_seconds AND
              NEW.effective_deadline_nanos >= OLD.effective_deadline_nanos
            )
          ) AND
          OLD.ended_seconds IS NULL AND NEW.ended_seconds IS NULL AND
          OLD.ended_nanos IS NULL AND NEW.ended_nanos IS NULL AND
          OLD.ended_by_principal_uid IS NULL AND
          NEW.ended_by_principal_uid IS NULL AND
          NEW.revision_count = OLD.revision_count + 1 AND
          OLD.ended_audit_seq IS NULL AND NEW.ended_audit_seq IS NULL AND
          OLD.current_audit_seq IS NOT NULL AND
          NEW.current_audit_seq IS NOT NULL AND
          NEW.current_audit_seq != OLD.current_audit_seq
        ) AND NOT (
          OLD.state = 1 AND NEW.state IN (3, 4) AND
          NEW.last_activity_seconds = OLD.last_activity_seconds AND
          NEW.last_activity_nanos = OLD.last_activity_nanos AND
          NEW.effective_deadline_seconds = OLD.effective_deadline_seconds AND
          NEW.effective_deadline_nanos = OLD.effective_deadline_nanos AND
          OLD.ended_seconds IS NULL AND NEW.ended_seconds IS NOT NULL AND
          OLD.ended_nanos IS NULL AND NEW.ended_nanos IS NOT NULL AND
          NEW.revision_count = OLD.revision_count + 1 AND
          OLD.ended_audit_seq IS NULL AND NEW.ended_audit_seq IS NOT NULL AND
          NEW.current_audit_seq = NEW.ended_audit_seq
        ) BEGIN
          SELECT RAISE(ABORT, 'Autonomy session liveness transition is invalid');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_activities_update
        BEFORE UPDATE ON autonomy_session_activities BEGIN
          SELECT RAISE(ABORT, 'Autonomy session activity is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS autonomy_session_activities_delete
        BEFORE DELETE ON autonomy_session_activities BEGIN
          SELECT RAISE(ABORT, 'Autonomy session activity is append-only');
        END;
        PRAGMA user_version = 42;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v42 autonomy activity migration violates foreign keys",
        );
      }
    });
    migrateV42.immediate();
    version = 42;
  }
  if (version < 43) {
    const migrateV43 = database.transaction(() => {
      const versionColumns = new Set(
        (database.query(
          "PRAGMA table_info(autonomy_session_versions)",
        ).all() as Array<{ name: string }>).map((column) => column.name),
      );
      database.exec(
        "DROP TRIGGER IF EXISTS autonomy_session_versions_update",
      );
      if (!versionColumns.has("state")) {
        database.exec(
          `ALTER TABLE autonomy_session_versions
           ADD COLUMN state INTEGER NOT NULL DEFAULT 1
           CHECK(state BETWEEN 1 AND 5)`,
        );
      }
      const versions = database.query(
        `SELECT autonomy_session_uid, valid_from_audit_seq, message
         FROM autonomy_session_versions
         ORDER BY autonomy_session_uid, valid_from_audit_seq`,
      ).all() as Array<{
        autonomy_session_uid: string;
        valid_from_audit_seq: SQLiteBlob;
        message: SQLiteBlob;
      }>;
      const updateState = database.query(
        `UPDATE autonomy_session_versions SET state = ?
         WHERE autonomy_session_uid = ? AND valid_from_audit_seq = ?`,
      );
      for (const row of versions) {
        const session = decodeStoredCanonical(
          AutonomySessionSchema,
          row.message,
          "schema v43 AutonomySession version is invalid",
        );
        if (
          session.state < AutonomyState.ACTIVE ||
          session.state > AutonomyState.SUPERSEDED
        ) {
          throw new DurableLedgerInvariantError(
            "schema v43 cannot project an invalid AutonomySession state",
          );
        }
        updateState.run(
          session.state,
          row.autonomy_session_uid,
          row.valid_from_audit_seq,
        );
      }
      database.exec(`
        CREATE INDEX IF NOT EXISTS autonomy_session_versions_state
          ON autonomy_session_versions(
            state, valid_from_audit_seq, valid_to_audit_seq,
            autonomy_session_uid
          );
        CREATE TRIGGER autonomy_session_versions_update
        BEFORE UPDATE ON autonomy_session_versions
        WHEN NOT (
          OLD.valid_to_audit_seq IS NULL AND
          NEW.valid_to_audit_seq IS NOT NULL AND
          NEW.autonomy_session_uid = OLD.autonomy_session_uid AND
          NEW.valid_from_audit_seq = OLD.valid_from_audit_seq AND
          NEW.state = OLD.state AND
          NEW.message = OLD.message AND
          NEW.message_sha256 = OLD.message_sha256
        ) BEGIN
          SELECT RAISE(ABORT, 'Autonomy session version transition is invalid');
        END;
        PRAGMA user_version = 43;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v43 autonomy read projection migration violates foreign keys",
        );
      }
    });
    migrateV43.immediate();
    version = 43;
  }
  if (version === 43) {
    const migrateV44 = database.transaction(() => {
      database.exec(`
        DROP INDEX recovery_successor_cancellations_actor;
        DROP INDEX recovery_successor_cancellations_pending_generation;
        ALTER TABLE recovery_successor_cancellations
          RENAME TO recovery_successor_cancellations_v43;
        CREATE TABLE recovery_successor_cancellations (
          successor_execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES recovery_successor_cleanup_proofs(successor_execution_lease_uid),
          cleanup_proof_sha256 BLOB NOT NULL CHECK(length(cleanup_proof_sha256) = 32),
          requesting_participant_uid TEXT REFERENCES participants(participant_uid),
          request_version INTEGER NOT NULL CHECK(request_version IN (1, 2)),
          attribution_kind INTEGER NOT NULL CHECK(attribution_kind IN (1, 2)),
          state INTEGER NOT NULL CHECK(state IN (4, 5)),
          reason_ref TEXT NOT NULL CHECK(length(reason_ref) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          committed_space_ledger_seq BLOB NOT NULL
            CHECK(length(committed_space_ledger_seq) = 8),
          finalized_at BLOB NOT NULL CHECK(length(finalized_at) > 0),
          pending_worker_generation BLOB
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              pending_worker_generation IS NULL OR
              (length(pending_worker_generation) = 8 AND
               pending_worker_generation != zeroblob(8))
            ),
          teardown_native_proof BLOB
            CHECK(teardown_native_proof IS NULL OR length(teardown_native_proof) = 40),
          teardown_observed_at BLOB
            CHECK(teardown_observed_at IS NULL OR length(teardown_observed_at) > 0),
          teardown_confirmed_at BLOB
            CHECK(teardown_confirmed_at IS NULL OR length(teardown_confirmed_at) > 0),
          teardown_receipt_sha256 BLOB
            CHECK(teardown_receipt_sha256 IS NULL OR length(teardown_receipt_sha256) = 32),
          CHECK (
            (request_version = 1 AND attribution_kind = 1 AND
             requesting_participant_uid IS NOT NULL) OR
            (request_version = 2 AND attribution_kind = 2 AND
             requesting_participant_uid IS NULL AND
             state = 5 AND reason_ref = 'lease_expired')
          )
        ) STRICT;
        INSERT INTO recovery_successor_cancellations(
          successor_execution_lease_uid, cleanup_proof_sha256,
          requesting_participant_uid, request_version, attribution_kind,
          state, reason_ref, idempotency_key, request_sha256, request,
          committed_space_ledger_seq, finalized_at, pending_worker_generation,
          teardown_native_proof, teardown_observed_at, teardown_confirmed_at,
          teardown_receipt_sha256
        )
        SELECT successor_execution_lease_uid, cleanup_proof_sha256,
               requesting_participant_uid, 1, 1,
               state, reason_ref, idempotency_key, request_sha256, request,
               committed_space_ledger_seq, finalized_at, pending_worker_generation,
               teardown_native_proof, teardown_observed_at, teardown_confirmed_at,
               teardown_receipt_sha256
        FROM recovery_successor_cancellations_v43;
        DROP TABLE recovery_successor_cancellations_v43;
        CREATE INDEX recovery_successor_cancellations_actor
          ON recovery_successor_cancellations(
            requesting_participant_uid, successor_execution_lease_uid
          );
        CREATE INDEX recovery_successor_cancellations_pending_generation
          ON recovery_successor_cancellations(
            pending_worker_generation, successor_execution_lease_uid
          );

        DROP TRIGGER autonomy_session_lease_invalidations_update;
        DROP TRIGGER autonomy_session_lease_invalidations_delete;
        ALTER TABLE autonomy_session_lease_invalidations
          RENAME TO autonomy_session_lease_invalidations_v43;
        CREATE TABLE autonomy_session_lease_invalidations (
          autonomy_session_uid TEXT NOT NULL
            REFERENCES autonomy_session_endings(autonomy_session_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          execution_lease_uid TEXT NOT NULL UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL,
          terminal_state INTEGER NOT NULL,
          reason_ref TEXT NOT NULL,
          worker_generation BLOB,
          interruption_sha256 BLOB,
          recovery_cancellation_request_sha256 BLOB
            CHECK(
              recovery_cancellation_request_sha256 IS NULL OR
              length(recovery_cancellation_request_sha256) = 32
            ),
          recovery_cleanup_proof_sha256 BLOB
            CHECK(
              recovery_cleanup_proof_sha256 IS NULL OR
              length(recovery_cleanup_proof_sha256) = 32
            ),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          CHECK (
            (recovery_cancellation_request_sha256 IS NULL AND
             recovery_cleanup_proof_sha256 IS NULL) OR
            (recovery_cancellation_request_sha256 IS NOT NULL AND
             recovery_cleanup_proof_sha256 IS NOT NULL AND
             prior_state = 1 AND interruption_sha256 IS NULL)
          ),
          PRIMARY KEY(autonomy_session_uid, ordinal)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO autonomy_session_lease_invalidations(
          autonomy_session_uid, ordinal, execution_lease_uid,
          prior_state, terminal_state, reason_ref,
          worker_generation, interruption_sha256,
          recovery_cancellation_request_sha256,
          recovery_cleanup_proof_sha256, row_sha256
        )
        SELECT autonomy_session_uid, ordinal, execution_lease_uid,
               prior_state, terminal_state, reason_ref,
               worker_generation, interruption_sha256,
               NULL, NULL, row_sha256
        FROM autonomy_session_lease_invalidations_v43;
        DROP TABLE autonomy_session_lease_invalidations_v43;
        CREATE TRIGGER autonomy_session_lease_invalidations_update
        BEFORE UPDATE ON autonomy_session_lease_invalidations BEGIN
          SELECT RAISE(ABORT, 'Autonomy lease invalidation is immutable');
        END;
        CREATE TRIGGER autonomy_session_lease_invalidations_delete
        BEFORE DELETE ON autonomy_session_lease_invalidations BEGIN
          SELECT RAISE(ABORT, 'Autonomy lease invalidation is append-only');
        END;
        PRAGMA user_version = 44;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v44 recovery successor attribution migration violates foreign keys",
        );
      }
    });
    migrateV44.immediate();
    version = 44;
  }
  if (version === 44) {
    const migrateV45 = database.transaction(() => {
      const preexistingBoard = database.query(
        `SELECT 1 FROM sqlite_master
         WHERE type = 'table' AND name = 'board_stream_heads'`,
      ).get() !== null;
      if (preexistingBoard) {
        const populated = ["board_events", "work_items", "work_attempts"]
          .some((table) =>
            (database.query(
              `SELECT 1 FROM ${table} LIMIT 1`,
            ).get() as unknown) !== null
          );
        if (populated) {
          throw new DurableLedgerInvariantError(
            "schema v45 migration refuses to discard preexisting Work ownership",
          );
        }
        database.exec(`
          DROP TABLE work_attempts;
          DROP TABLE work_items;
          DROP TABLE board_events;
          DROP TABLE board_stream_heads;
        `);
      }
      database.exec(`
        CREATE TABLE board_stream_heads (
          space_uid TEXT PRIMARY KEY NOT NULL REFERENCES spaces(space_uid),
          last_seq BLOB NOT NULL CHECK(length(last_seq) = 8)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO board_stream_heads(space_uid, last_seq)
          SELECT space_uid, X'0000000000000000' FROM spaces;
        CREATE TABLE board_events (
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          seq BLOB NOT NULL CHECK(length(seq) = 8),
          envelope BLOB NOT NULL CHECK(length(envelope) > 0),
          envelope_sha256 BLOB NOT NULL CHECK(length(envelope_sha256) = 32),
          PRIMARY KEY(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER board_events_update
        BEFORE UPDATE ON board_events BEGIN
          SELECT RAISE(ABORT, 'Board event history is immutable');
        END;
        CREATE TRIGGER board_events_delete
        BEFORE DELETE ON board_events BEGIN
          SELECT RAISE(ABORT, 'Board event history is append-only');
        END;

        CREATE TABLE work_items (
          work_item_uid TEXT PRIMARY KEY NOT NULL,
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 6),
          mode INTEGER NOT NULL CHECK(mode BETWEEN 1 AND 3),
          autonomy_session_uid TEXT REFERENCES autonomy_sessions(autonomy_session_uid),
          budget_uid TEXT REFERENCES budgets(budget_uid),
          revision_count INTEGER NOT NULL CHECK(revision_count > 0),
          last_attempt_uid TEXT,
          message BLOB NOT NULL CHECK(length(message) > 0),
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32)
        ) STRICT;
        CREATE INDEX work_items_space_state
          ON work_items(space_uid, state, work_item_uid);
        CREATE INDEX work_items_thread_state
          ON work_items(thread_uid, state, work_item_uid);
        CREATE INDEX work_items_autonomy_state
          ON work_items(autonomy_session_uid, state, work_item_uid);

        CREATE TABLE work_attempts (
          work_attempt_uid TEXT PRIMARY KEY NOT NULL,
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          trigger INTEGER NOT NULL CHECK(trigger BETWEEN 1 AND 3),
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 9),
          autonomy_session_uid TEXT REFERENCES autonomy_sessions(autonomy_session_uid),
          dispatch_uid TEXT UNIQUE REFERENCES dispatches(dispatch_uid),
          message BLOB NOT NULL CHECK(length(message) > 0),
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32)
        ) STRICT;
        CREATE UNIQUE INDEX work_attempts_one_active
          ON work_attempts(work_item_uid)
          WHERE state IN (1, 2, 3, 4, 5);
        CREATE INDEX work_attempts_space_state
          ON work_attempts(space_uid, state, work_attempt_uid);
        CREATE INDEX work_attempts_autonomy_state
          ON work_attempts(autonomy_session_uid, state, work_attempt_uid);

        PRAGMA user_version = 45;
      `);
      const spaces = database.query(
        "SELECT message FROM spaces ORDER BY space_uid",
      ).all() as Array<{ message: SQLiteBlob }>;
      for (const row of spaces) {
        const space = decodeStoredCanonical(
          SpaceSchema,
          row.message,
          "schema v45 Space is invalid",
        );
        if (space.status === SpaceStatus.ARCHIVED) {
          appendBoardStreamEndInsideTransaction(database, boardEventMaxFrameBytes, 
            space.spaceUid,
            undefined,
            timestampDate(
              requireMessage(
                space.archivedAt,
                "schema v45 archived Space.archived_at",
              ),
              "schema v45 archived Space.archived_at",
            ),
            "space_archived",
          );
        }
      }
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v45 Work ownership migration violates foreign keys",
        );
      }
    });
    migrateV45.immediate();
    version = 45;
  }
  if (version === 45) {
    const migrateV46 = database.transaction(() => {
      database.exec("PRAGMA user_version = 46");
    });
    migrateV46.immediate();
    version = 46;
  }
  if (version === 46) {
    const migrateV47 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS work_dispatch_bindings (
          work_attempt_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES work_attempts(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL UNIQUE REFERENCES dispatches(dispatch_uid),
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          work_item BLOB NOT NULL CHECK(length(work_item) > 0),
          work_item_sha256 BLOB NOT NULL CHECK(length(work_item_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          authority_policy_revision_sha256 BLOB NOT NULL
            CHECK(length(authority_policy_revision_sha256) = 32),
          authority_binding_sha256 BLOB NOT NULL
            CHECK(length(authority_binding_sha256) = 32),
          binding_sha256 BLOB NOT NULL CHECK(length(binding_sha256) = 32),
          conversation_seq BLOB NOT NULL CHECK(length(conversation_seq) = 8),
          board_seq BLOB NOT NULL CHECK(length(board_seq) = 8),
          bound_at BLOB NOT NULL CHECK(length(bound_at) > 0),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          FOREIGN KEY(space_uid, conversation_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, board_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_bindings_update
        BEFORE UPDATE ON work_dispatch_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch binding is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_bindings_delete
        BEFORE DELETE ON work_dispatch_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch binding is append-only');
        END;
        PRAGMA user_version = 47;
      `);
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v47 Work Dispatch binding migration violates foreign keys",
        );
      }
    });
    migrateV47.immediate();
    version = 47;
  }
  if (version === 47) {
    const migrateV48 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS work_dispatch_cancellation_intents (
          dispatch_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES work_dispatch_bindings(dispatch_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          actor_principal_uid TEXT NOT NULL,
          actor_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          accepted_at BLOB NOT NULL CHECK(length(accepted_at) > 0),
          target_set_sha256 BLOB NOT NULL CHECK(length(target_set_sha256) = 32),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_cancellation_intents_update
        BEFORE UPDATE ON work_dispatch_cancellation_intents BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch cancellation intent is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_cancellation_intents_delete
        BEFORE DELETE ON work_dispatch_cancellation_intents BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch cancellation intent is append-only');
        END;

        CREATE TABLE IF NOT EXISTS work_dispatch_terminal_bindings (
          work_attempt_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES work_dispatch_bindings(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL UNIQUE
            REFERENCES work_dispatch_bindings(dispatch_uid),
          outcome INTEGER NOT NULL CHECK(outcome IN (6, 7, 9)),
          conversation_seq BLOB NOT NULL CHECK(length(conversation_seq) = 8),
          conversation_envelope_sha256 BLOB NOT NULL
            CHECK(length(conversation_envelope_sha256) = 32),
          attempt_board_seq BLOB NOT NULL CHECK(length(attempt_board_seq) = 8),
          item_board_seq BLOB NOT NULL CHECK(length(item_board_seq) = 8),
          cancellation_intent_sha256 BLOB
            CHECK(cancellation_intent_sha256 IS NULL OR
                  length(cancellation_intent_sha256) = 32),
          work_attempt BLOB NOT NULL CHECK(length(work_attempt) > 0),
          work_attempt_sha256 BLOB NOT NULL
            CHECK(length(work_attempt_sha256) = 32),
          work_item BLOB NOT NULL CHECK(length(work_item) > 0),
          work_item_sha256 BLOB NOT NULL CHECK(length(work_item_sha256) = 32),
          projected_at BLOB NOT NULL CHECK(length(projected_at) > 0),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          FOREIGN KEY(space_uid, conversation_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, attempt_board_seq)
            REFERENCES board_events(space_uid, seq),
          FOREIGN KEY(space_uid, item_board_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_terminal_bindings_update
        BEFORE UPDATE ON work_dispatch_terminal_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch terminal binding is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_terminal_bindings_delete
        BEFORE DELETE ON work_dispatch_terminal_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch terminal binding is append-only');
        END;
      `);
      const boundDispatches = database.query(
        `SELECT dispatch_uid, space_uid, conversation_seq
         FROM work_dispatch_bindings ORDER BY dispatch_uid`,
      ).all() as Array<{
        dispatch_uid: string;
        space_uid: string;
        conversation_seq: SQLiteBlob;
      }>;
      for (const binding of boundDispatches) {
        const dispatch = readRequired(database, 
          "dispatches",
          "dispatch_uid",
          binding.dispatch_uid,
          DispatchSchema,
        );
        if (!terminalDispatch(dispatch.status)) continue;
        const candidates = database.query(
          `SELECT envelope
           FROM space_ledger
           WHERE space_uid = ? AND seq > ?
           ORDER BY seq`,
        ).all(
          binding.space_uid,
          binding.conversation_seq,
        ) as Array<{
          envelope: SQLiteBlob;
        }>;
        const terminalFacts = candidates.flatMap((row) => {
          const envelope = decodeStoredCanonical(
            EventEnvelopeSchema,
            row.envelope,
            "schema v48 terminal Dispatch envelope is invalid",
          );
          if (
            envelope.event.case !== "ledger" ||
            terminalDispatchSnapshot(envelope.event.value)?.dispatchUid !==
              binding.dispatch_uid
          ) {
            return [];
          }
          return [{
            envelope,
            event: envelope.event.value,
            envelopeSha256: sha256(row.envelope),
          }];
        });
        if (terminalFacts.length !== 1) {
          throw new DurableLedgerInvariantError(
            "schema v48 cannot reconstruct terminal Work Dispatch evidence",
          );
        }
        const fact = terminalFacts[0]!;
        projectBoundWorkDispatchTerminalInsideTransaction(database, boardEventMaxFrameBytes, 
          fact.event,
          fact.envelope,
          fact.envelopeSha256,
        );
      }
      database.exec("PRAGMA user_version = 48");
      if (
        (database.query(
          "PRAGMA foreign_key_check",
        ).all() as unknown[]).length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v48 Work Dispatch terminal migration violates foreign keys",
        );
      }
    });
    migrateV48.immediate();
    version = 48;
  }
  if (version === 48) {
    const migrateV49 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS work_dispatch_state_floors (
          work_attempt_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES work_dispatch_bindings(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL UNIQUE
            REFERENCES work_dispatch_bindings(dispatch_uid),
          conversation_floor_seq BLOB NOT NULL CHECK(length(conversation_floor_seq) = 8),
          dispatch_status INTEGER NOT NULL,
          work_attempt_state INTEGER NOT NULL,
          work_item_state INTEGER NOT NULL,
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          FOREIGN KEY(space_uid, conversation_floor_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_state_floors_update
        BEFORE UPDATE ON work_dispatch_state_floors BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch state floor is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_state_floors_delete
        BEFORE DELETE ON work_dispatch_state_floors BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch state floor is append-only');
        END;

        CREATE TABLE IF NOT EXISTS work_dispatch_state_transitions (
          work_attempt_uid TEXT NOT NULL
            REFERENCES work_dispatch_bindings(work_attempt_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal > 0),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL
            REFERENCES work_dispatch_bindings(dispatch_uid),
          ask_uid TEXT NOT NULL REFERENCES asks(ask_uid),
          from_dispatch_status INTEGER NOT NULL,
          to_dispatch_status INTEGER NOT NULL,
          override_allowance_set_sha256 BLOB
            CHECK(
              override_allowance_set_sha256 IS NULL OR
              length(override_allowance_set_sha256) = 32
            ),
          from_attempt_state INTEGER NOT NULL,
          to_attempt_state INTEGER NOT NULL,
          from_item_state INTEGER NOT NULL,
          to_item_state INTEGER NOT NULL,
          conversation_seq BLOB NOT NULL CHECK(length(conversation_seq) = 8),
          conversation_envelope_sha256 BLOB NOT NULL
            CHECK(length(conversation_envelope_sha256) = 32),
          ask_evidence_seq BLOB NOT NULL CHECK(length(ask_evidence_seq) = 8),
          ask_evidence_envelope_sha256 BLOB NOT NULL
            CHECK(length(ask_evidence_envelope_sha256) = 32),
          attempt_board_seq BLOB NOT NULL CHECK(length(attempt_board_seq) = 8),
          item_board_seq BLOB NOT NULL CHECK(length(item_board_seq) = 8),
          work_attempt BLOB NOT NULL CHECK(length(work_attempt) > 0),
          work_attempt_sha256 BLOB NOT NULL CHECK(length(work_attempt_sha256) = 32),
          work_item BLOB NOT NULL CHECK(length(work_item) > 0),
          work_item_sha256 BLOB NOT NULL CHECK(length(work_item_sha256) = 32),
          projected_at BLOB NOT NULL CHECK(length(projected_at) > 0),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(work_attempt_uid, ordinal),
          UNIQUE(space_uid, conversation_seq),
          FOREIGN KEY(space_uid, conversation_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, ask_evidence_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, attempt_board_seq)
            REFERENCES board_events(space_uid, seq),
          FOREIGN KEY(space_uid, item_board_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_state_transitions_update
        BEFORE UPDATE ON work_dispatch_state_transitions BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch state transition is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_dispatch_state_transitions_delete
        BEFORE DELETE ON work_dispatch_state_transitions BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch state transition is append-only');
        END;
      `);
      const bindings = database.query(
        `SELECT work_attempt_uid, work_item_uid, space_uid, dispatch_uid
         FROM work_dispatch_bindings ORDER BY work_attempt_uid`,
      ).all() as Array<{
        work_attempt_uid: string;
        work_item_uid: string;
        space_uid: string;
        dispatch_uid: string;
      }>;
      for (const binding of bindings) {
        const dispatch = readRequired(database, 
          "dispatches",
          "dispatch_uid",
          binding.dispatch_uid,
          DispatchSchema,
        );
        let attempt = readRequired(database, 
          "work_attempts",
          "work_attempt_uid",
          binding.work_attempt_uid,
          WorkAttemptSchema,
        );
        let item = readWorkItemProjection(database, binding.work_item_uid);
        if (
          dispatch.status === DispatchStatus.BLOCKED &&
          attempt.state === WorkAttemptState.DISPATCHED &&
          item.state === WorkItemState.RUNNING
        ) {
          const rows = database.query(
            `SELECT envelope FROM space_ledger
             WHERE space_uid = ? ORDER BY seq DESC`,
          ).all(binding.space_uid) as Array<{ envelope: SQLiteBlob }>;
          const blocked = rows.map((row) => ({
            bytes: row.envelope,
            envelope: decodeStoredCanonical(
              EventEnvelopeSchema,
              row.envelope,
              "schema v49 blocked Dispatch envelope is invalid",
            ),
          })).find(({ envelope }) =>
            envelope.event.case === "ledger" &&
            envelope.event.value.event.case === "dispatchStatusChanged" &&
            envelope.event.value.event.value.dispatchUid ===
              binding.dispatch_uid &&
            envelope.event.value.event.value.status === DispatchStatus.BLOCKED
          );
          if (blocked === undefined) {
            throw new DurableLedgerInvariantError(
              "schema v49 cannot reconstruct blocked Work Dispatch",
            );
          }
          if (blocked.envelope.event.case !== "ledger") {
            throw new DurableLedgerInvariantError(
              "schema v49 blocked Dispatch evidence is not a ledger event",
            );
          }
          projectBoundWorkDispatchStateInsideTransaction(database, boardEventMaxFrameBytes, 
            blocked.envelope.event.value,
            blocked.envelope,
            sha256(blocked.bytes),
            true,
          );
          attempt = readRequired(database, 
            "work_attempts",
            "work_attempt_uid",
            binding.work_attempt_uid,
            WorkAttemptSchema,
          );
          item = readWorkItemProjection(database, binding.work_item_uid);
        }
        const head = database.query(
          "SELECT last_seq FROM stream_heads WHERE space_uid = ?",
        ).get(binding.space_uid) as { last_seq: SQLiteBlob } | null;
        if (head === null) {
          throw new DurableLedgerInvariantError(
            "schema v49 Work Dispatch state floor lost its stream head",
          );
        }
        insertWorkDispatchStateFloorInsideTransaction(database, 
          binding,
          head.last_seq,
          dispatch.status,
          attempt.state,
          item.state,
          true,
        );
      }
      database.exec("PRAGMA user_version = 49");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v49 Work Dispatch state migration violates foreign keys",
        );
      }
    });
    migrateV49.immediate();
    version = 49;
  }
  if (version < 50) {
    const migrateV50 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS grant_evaluator_authority (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          local_owner_principal_uid TEXT NOT NULL,
          security_profile BLOB NOT NULL CHECK(length(security_profile) > 0),
          capability_registry BLOB NOT NULL CHECK(length(capability_registry) > 0),
          revision_sha256 BLOB NOT NULL CHECK(length(revision_sha256) = 32)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS grant_evaluator_authority_update
        BEFORE UPDATE ON grant_evaluator_authority BEGIN
          SELECT RAISE(ABORT, 'Grant evaluator authority is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_evaluator_authority_delete
        BEFORE DELETE ON grant_evaluator_authority BEGIN
          SELECT RAISE(ABORT, 'Grant evaluator authority is permanent');
        END;

        CREATE TABLE IF NOT EXISTS work_start_eligibility (
          work_attempt_uid TEXT PRIMARY KEY
            REFERENCES work_attempts(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request BLOB NOT NULL CHECK(length(request) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          pre_work_item BLOB NOT NULL CHECK(length(pre_work_item) > 0),
          pre_work_item_sha256 BLOB NOT NULL
            CHECK(length(pre_work_item_sha256) = 32),
          actor_context BLOB NOT NULL CHECK(length(actor_context) > 0),
          actor_context_sha256 BLOB NOT NULL
            CHECK(length(actor_context_sha256) = 32),
          actor_response BLOB NOT NULL CHECK(length(actor_response) > 0),
          actor_response_sha256 BLOB NOT NULL
            CHECK(length(actor_response_sha256) = 32),
          execution_context BLOB NOT NULL CHECK(length(execution_context) > 0),
          execution_context_sha256 BLOB NOT NULL
            CHECK(length(execution_context_sha256) = 32),
          execution_response BLOB NOT NULL CHECK(length(execution_response) > 0),
          execution_response_sha256 BLOB NOT NULL
            CHECK(length(execution_response_sha256) = 32),
          evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
          evaluator_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluator_revision_sha256) = 32),
          grant_audit_as_of_seq BLOB NOT NULL
            CHECK(length(grant_audit_as_of_seq) = 8),
          attempt_board_seq BLOB NOT NULL CHECK(length(attempt_board_seq) = 8),
          item_board_seq BLOB NOT NULL CHECK(length(item_board_seq) = 8),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          UNIQUE(space_uid, attempt_board_seq),
          UNIQUE(space_uid, item_board_seq),
          FOREIGN KEY(space_uid, attempt_board_seq)
            REFERENCES board_events(space_uid, seq),
          FOREIGN KEY(space_uid, item_board_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS work_start_eligibility_update
        BEFORE UPDATE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_start_eligibility_delete
        BEFORE DELETE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is append-only');
        END;

        PRAGMA user_version = 50;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v50 Grant evaluator migration violates foreign keys",
        );
      }
    });
    migrateV50.immediate();
    version = 50;
  }
  if (version < 51) {
    const migrateV51 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS principal_authorization_mirror_head (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          host_uid TEXT NOT NULL,
          last_seq INTEGER NOT NULL CHECK(last_seq > 0),
          last_digest_sha256 BLOB NOT NULL
            CHECK(length(last_digest_sha256) = 32)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS principal_authorization_mirror_changes (
          seq INTEGER PRIMARY KEY CHECK(seq > 0),
          host_uid TEXT NOT NULL,
          principal_uid TEXT NOT NULL,
          principal_message BLOB NOT NULL CHECK(length(principal_message) > 0),
          local_owner INTEGER NOT NULL CHECK(local_owner IN (0, 1)),
          disabled_at_ms INTEGER,
          kind TEXT NOT NULL CHECK(kind IN ('created', 'disabled')),
          previous_digest_sha256 BLOB NOT NULL
            CHECK(length(previous_digest_sha256) = 32),
          row_digest_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(row_digest_sha256) = 32),
          committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms >= 0),
          CHECK(
            (kind = 'created' AND disabled_at_ms IS NULL) OR
            (kind = 'disabled' AND disabled_at_ms IS NOT NULL AND local_owner = 0)
          )
        ) STRICT;
        CREATE INDEX IF NOT EXISTS principal_authorization_mirror_principal
          ON principal_authorization_mirror_changes(principal_uid, seq);
        CREATE TRIGGER IF NOT EXISTS principal_authorization_mirror_changes_update
        BEFORE UPDATE ON principal_authorization_mirror_changes BEGIN
          SELECT RAISE(ABORT, 'Principal authorization mirror is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS principal_authorization_mirror_changes_delete
        BEFORE DELETE ON principal_authorization_mirror_changes BEGIN
          SELECT RAISE(ABORT, 'Principal authorization mirror is append-only');
        END;
        PRAGMA user_version = 51;
      `);
    });
    migrateV51.immediate();
    version = 51;
  }
  if (version < 52) {
    const migrateV52 = database.transaction(() => {
      const columns = database.query(
        "PRAGMA table_info(work_start_eligibility)",
      ).all() as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      if (!names.has("evidence_version")) {
        database.exec(
          "ALTER TABLE work_start_eligibility ADD COLUMN evidence_version INTEGER NOT NULL DEFAULT 1 CHECK(evidence_version IN (1, 2))",
        );
      }
      for (
        const [name, declaration] of [
          [
            "principal_authorization_host_uid",
            "TEXT",
          ],
          [
            "principal_authorization_as_of_seq",
            "INTEGER CHECK(principal_authorization_as_of_seq IS NULL OR principal_authorization_as_of_seq > 0)",
          ],
          [
            "principal_authorization_as_of_digest",
            "BLOB CHECK(principal_authorization_as_of_digest IS NULL OR length(principal_authorization_as_of_digest) = 32)",
          ],
          [
            "actor_principal_source_seq",
            "INTEGER CHECK(actor_principal_source_seq IS NULL OR actor_principal_source_seq > 0)",
          ],
          [
            "actor_principal_source_digest",
            "BLOB CHECK(actor_principal_source_digest IS NULL OR length(actor_principal_source_digest) = 32)",
          ],
          [
            "execution_principal_source_seq",
            "INTEGER CHECK(execution_principal_source_seq IS NULL OR execution_principal_source_seq > 0)",
          ],
          [
            "execution_principal_source_digest",
            "BLOB CHECK(execution_principal_source_digest IS NULL OR length(execution_principal_source_digest) = 32)",
          ],
          [
            "grant_set_sha256",
            "BLOB CHECK(grant_set_sha256 IS NULL OR length(grant_set_sha256) = 32)",
          ],
        ] as const
      ) {
        if (!names.has(name)) {
          database.exec(
            `ALTER TABLE work_start_eligibility ADD COLUMN ${name} ${declaration}`,
          );
        }
      }
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS work_start_eligibility_v2_insert
        BEFORE INSERT ON work_start_eligibility
        WHEN NEW.evidence_version != 2 OR
             NEW.principal_authorization_host_uid IS NULL OR
             NEW.principal_authorization_as_of_seq IS NULL OR
             NEW.principal_authorization_as_of_digest IS NULL OR
             NEW.actor_principal_source_seq IS NULL OR
             NEW.actor_principal_source_digest IS NULL OR
             NEW.execution_principal_source_seq IS NULL OR
             NEW.execution_principal_source_digest IS NULL OR
             NEW.grant_set_sha256 IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Fresh Work eligibility requires Principal evidence v2');
        END;
        PRAGMA user_version = 52;
      `);
    });
    migrateV52.immediate();
    version = 52;
  }
  if (version < 53) {
    const migrateV53 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS work_start_denials (
          principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          request BLOB NOT NULL CHECK(length(request) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          pre_work_item BLOB NOT NULL CHECK(length(pre_work_item) > 0),
          pre_work_item_sha256 BLOB NOT NULL
            CHECK(length(pre_work_item_sha256) = 32),
          board_as_of_seq BLOB NOT NULL CHECK(length(board_as_of_seq) = 8),
          actor_context BLOB NOT NULL CHECK(length(actor_context) > 0),
          actor_context_sha256 BLOB NOT NULL
            CHECK(length(actor_context_sha256) = 32),
          actor_response BLOB NOT NULL CHECK(length(actor_response) > 0),
          actor_response_sha256 BLOB NOT NULL
            CHECK(length(actor_response_sha256) = 32),
          execution_context BLOB,
          execution_context_sha256 BLOB
            CHECK(execution_context_sha256 IS NULL OR
                  length(execution_context_sha256) = 32),
          execution_response BLOB,
          execution_response_sha256 BLOB
            CHECK(execution_response_sha256 IS NULL OR
                  length(execution_response_sha256) = 32),
          evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
          evaluator_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluator_revision_sha256) = 32),
          grant_audit_as_of_seq BLOB NOT NULL
            CHECK(length(grant_audit_as_of_seq) = 8),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          principal_authorization_host_uid TEXT NOT NULL,
          principal_authorization_as_of_seq INTEGER NOT NULL
            CHECK(principal_authorization_as_of_seq > 0),
          principal_authorization_as_of_digest BLOB NOT NULL
            CHECK(length(principal_authorization_as_of_digest) = 32),
          actor_principal_source_seq INTEGER NOT NULL
            CHECK(actor_principal_source_seq > 0),
          actor_principal_source_digest BLOB NOT NULL
            CHECK(length(actor_principal_source_digest) = 32),
          execution_principal_source_seq INTEGER
            CHECK(execution_principal_source_seq IS NULL OR
                  execution_principal_source_seq > 0),
          execution_principal_source_digest BLOB
            CHECK(execution_principal_source_digest IS NULL OR
                  length(execution_principal_source_digest) = 32),
          denied_subject_kind INTEGER NOT NULL
            CHECK(denied_subject_kind IN (1, 2)),
          denial BLOB NOT NULL CHECK(length(denial) > 0),
          denial_sha256 BLOB NOT NULL CHECK(length(denial_sha256) = 32),
          error BLOB NOT NULL CHECK(length(error) > 0),
          error_sha256 BLOB NOT NULL CHECK(length(error_sha256) = 32),
          denial_audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(principal_uid, method, idempotency_key),
          CHECK(
            (
              denied_subject_kind = 1 AND
              execution_context IS NULL AND
              execution_context_sha256 IS NULL AND
              execution_response IS NULL AND
              execution_response_sha256 IS NULL AND
              execution_principal_source_seq IS NULL AND
              execution_principal_source_digest IS NULL
            ) OR (
              denied_subject_kind = 2 AND
              execution_context IS NOT NULL AND
              execution_context_sha256 IS NOT NULL AND
              execution_response IS NOT NULL AND
              execution_response_sha256 IS NOT NULL AND
              execution_principal_source_seq IS NOT NULL AND
              execution_principal_source_digest IS NOT NULL
            )
          )
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS work_start_denials_update
        BEFORE UPDATE ON work_start_denials BEGIN
          SELECT RAISE(ABORT, 'Work Start denial is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_start_denials_delete
        BEFORE DELETE ON work_start_denials BEGIN
          SELECT RAISE(ABORT, 'Work Start denial is append-only');
        END;
        PRAGMA user_version = 53;
      `);
    });
    migrateV53.immediate();
    version = 53;
  }
  if (version < 54) {
    const migrateV54 = database.transaction(() => {
      database.exec(`
        CREATE INDEX IF NOT EXISTS grants_due_expiry
          ON grants(
            terminal_audit_seq,
            expires_seconds,
            expires_nanos,
            grant_uid
          );
        PRAGMA user_version = 54;
      `);
    });
    migrateV54.immediate();
    version = 54;
  }
  if (version < 55) {
    const migrateV55 = database.transaction(() => {
      database.exec("DROP TRIGGER IF EXISTS grants_update");
      database.exec("DROP TRIGGER IF EXISTS grants_v55_insert");
      const columns = database.query(
        "PRAGMA table_info(grants)",
      ).all() as Array<{ name: string }>;
      const names = new Set(columns.map((column) => column.name));
      for (
        const [name, declaration] of [
          ["natural_participant_uid", "TEXT"],
          ["scope_kind", "INTEGER CHECK(scope_kind BETWEEN 1 AND 4)"],
          ["scope_key", "BLOB"],
          [
            "current_audit_seq",
            "BLOB REFERENCES grant_audit_records(seq) CHECK(current_audit_seq IS NULL OR length(current_audit_seq) = 8)",
          ],
        ] as const
      ) {
        if (!names.has(name)) {
          database.exec(
            `ALTER TABLE grants ADD COLUMN ${name} ${declaration}`,
          );
        }
      }
      const rows = database.query(
        `SELECT grant_uid, message, participant_uid,
                created_audit_seq, terminal_audit_seq
         FROM grants ORDER BY grant_uid`,
      ).all() as Array<{
        grant_uid: string;
        message: SQLiteBlob;
        participant_uid: string | null;
        created_audit_seq: SQLiteBlob;
        terminal_audit_seq: SQLiteBlob | null;
      }>;
      const update = database.query(
        `UPDATE grants
         SET natural_participant_uid = ?, scope_kind = ?, scope_key = ?,
             current_audit_seq = ?
         WHERE grant_uid = ?`,
      );
      for (const row of rows) {
        const grant = decodeStoredCanonical(
          GrantSchema,
          row.message,
          "schema v55 Grant is invalid",
        );
        const scope = requireMessage(grant.scope, "schema v55 Grant.scope");
        const open = database.query(
          `SELECT valid_from_audit_seq
           FROM grant_versions
           WHERE grant_uid = ? AND valid_to_audit_seq IS NULL`,
        ).all(row.grant_uid) as Array<{
          valid_from_audit_seq: SQLiteBlob;
        }>;
        if (
          grant.grantUid !== row.grant_uid ||
          (grant.participantUid ?? null) !== row.participant_uid ||
          open.length !== 1
        ) {
          throw new DurableLedgerInvariantError(
            "schema v55 cannot normalize an invalid Grant projection",
          );
        }
        update.run(
          grant.participantUid ?? "",
          grantScopeKindCode(scope),
          canonicalProtoBytes(GrantScopeSchema, scope),
          open[0]!.valid_from_audit_seq,
          row.grant_uid,
        );
      }
      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS grants_one_live_natural_key
          ON grants(
            principal_uid, natural_participant_uid, capability,
            scope_kind, scope_key, decision
          )
          WHERE terminal_audit_seq IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS grant_versions_one_open
          ON grant_versions(grant_uid)
          WHERE valid_to_audit_seq IS NULL;
        CREATE TRIGGER grants_v55_insert
        BEFORE INSERT ON grants
        WHEN NEW.natural_participant_uid IS NULL OR
             NEW.scope_kind IS NULL OR NEW.scope_key IS NULL OR
             NEW.current_audit_seq IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Grant natural-key projection is required');
        END;
        CREATE TRIGGER grants_update
        BEFORE UPDATE ON grants
        WHEN NOT (
          (
            OLD.terminal_audit_seq IS NULL AND
            NEW.terminal_audit_seq IS NULL AND
            OLD.terminal_kind IS NULL AND NEW.terminal_kind IS NULL AND
            NEW.grant_uid = OLD.grant_uid AND
            NEW.created_audit_seq = OLD.created_audit_seq AND
            NEW.capability = OLD.capability AND
            NEW.principal_uid = OLD.principal_uid AND
            NEW.participant_uid IS OLD.participant_uid AND
            NEW.natural_participant_uid = OLD.natural_participant_uid AND
            NEW.scope_kind = OLD.scope_kind AND
            NEW.scope_key = OLD.scope_key AND
            NEW.decision = OLD.decision AND
            NEW.revoked = OLD.revoked AND NEW.revoked = 0 AND
            NEW.current_audit_seq != OLD.current_audit_seq
          ) OR (
            OLD.terminal_audit_seq IS NULL AND
            OLD.terminal_kind IS NULL AND
            NEW.terminal_audit_seq IS NOT NULL AND
            NEW.terminal_kind IN (1, 2) AND
            NEW.current_audit_seq = NEW.terminal_audit_seq AND
            NEW.grant_uid = OLD.grant_uid AND
            NEW.created_audit_seq = OLD.created_audit_seq AND
            NEW.capability = OLD.capability AND
            NEW.principal_uid = OLD.principal_uid AND
            NEW.participant_uid IS OLD.participant_uid AND
            NEW.natural_participant_uid = OLD.natural_participant_uid AND
            NEW.scope_kind = OLD.scope_kind AND
            NEW.scope_key = OLD.scope_key AND
            NEW.decision = OLD.decision AND
            NEW.level = OLD.level AND
            NEW.expires_seconds IS OLD.expires_seconds AND
            NEW.expires_nanos IS OLD.expires_nanos AND
            (
              (NEW.terminal_kind = 1 AND OLD.revoked = 0 AND NEW.revoked = 1) OR
              (NEW.terminal_kind = 2 AND OLD.revoked = NEW.revoked)
            )
          )
        ) BEGIN
          SELECT RAISE(ABORT, 'Grant transition is invalid');
        END;
        PRAGMA user_version = 55;
      `);
    });
    migrateV55.immediate();
    version = 55;
  }
  if (version < 56) {
    const migrateV56 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS grant_prompt_policy_authority (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          policy BLOB NOT NULL CHECK(length(policy) > 0),
          revision_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(revision_sha256) = 32)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_policy_authority_update
        BEFORE UPDATE ON grant_prompt_policy_authority BEGIN
          SELECT RAISE(ABORT, 'Grant prompt policy authority is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_policy_authority_delete
        BEFORE DELETE ON grant_prompt_policy_authority BEGIN
          SELECT RAISE(ABORT, 'Grant prompt policy authority is permanent');
        END;

        CREATE TABLE IF NOT EXISTS grant_prompt_asks (
          ask_uid TEXT PRIMARY KEY REFERENCES asks(ask_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          asking_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          context BLOB NOT NULL CHECK(length(context) > 0),
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          principal_uid TEXT NOT NULL,
          natural_participant_uid TEXT NOT NULL,
          capability TEXT NOT NULL CHECK(length(capability) > 0),
          level INTEGER NOT NULL CHECK(level BETWEEN 1 AND 4),
          natural_space_uid TEXT NOT NULL,
          natural_terminal_uid TEXT NOT NULL,
          natural_path TEXT NOT NULL,
          prompt_key_sha256 BLOB NOT NULL
            CHECK(length(prompt_key_sha256) = 32),
          raised_space_seq BLOB NOT NULL CHECK(length(raised_space_seq) = 8),
          initial_evaluation_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(initial_evaluation_audit_seq) = 8),
          policy_revision_sha256 BLOB NOT NULL
            REFERENCES grant_prompt_policy_authority(revision_sha256)
            CHECK(length(policy_revision_sha256) = 32),
          resolved_space_seq BLOB
            CHECK(resolved_space_seq IS NULL OR length(resolved_space_seq) = 8),
          resolved_grant_audit_seq BLOB
            REFERENCES grant_audit_records(seq)
            CHECK(
              resolved_grant_audit_seq IS NULL OR
              length(resolved_grant_audit_seq) = 8
            ),
          identity_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(identity_sha256) = 32),
          UNIQUE(space_uid, raised_space_seq),
          UNIQUE(space_uid, resolved_space_seq),
          UNIQUE(ask_uid, resolved_space_seq),
          FOREIGN KEY(space_uid, raised_space_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, resolved_space_seq)
            REFERENCES space_ledger(space_uid, seq),
          CHECK(
            (resolved_space_seq IS NULL) =
            (resolved_grant_audit_seq IS NULL)
          )
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS grant_prompt_asks_one_pending_context
          ON grant_prompt_asks(prompt_key_sha256)
          WHERE resolved_space_seq IS NULL;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_asks_static_update
        BEFORE UPDATE OF
          ask_uid, space_uid, thread_uid, asking_participant_uid,
          context, context_sha256, principal_uid, natural_participant_uid,
          capability, level, natural_space_uid, natural_terminal_uid,
          natural_path, prompt_key_sha256, raised_space_seq,
          initial_evaluation_audit_seq, policy_revision_sha256,
          identity_sha256
        ON grant_prompt_asks BEGIN
          SELECT RAISE(ABORT, 'Grant prompt identity is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_asks_resolution_update
        BEFORE UPDATE OF resolved_space_seq, resolved_grant_audit_seq
        ON grant_prompt_asks
        WHEN OLD.resolved_space_seq IS NOT NULL OR
             OLD.resolved_grant_audit_seq IS NOT NULL OR
             NEW.resolved_space_seq IS NULL OR
             NEW.resolved_grant_audit_seq IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Grant prompt resolves exactly once');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_asks_delete
        BEFORE DELETE ON grant_prompt_asks BEGIN
          SELECT RAISE(ABORT, 'Grant prompts are append-only');
        END;

        CREATE TABLE IF NOT EXISTS work_start_prompt_actions (
          owner_principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          request BLOB NOT NULL CHECK(length(request) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          pre_work_item BLOB NOT NULL CHECK(length(pre_work_item) > 0),
          pre_work_item_sha256 BLOB NOT NULL
            CHECK(length(pre_work_item_sha256) = 32),
          board_as_of_seq BLOB NOT NULL CHECK(length(board_as_of_seq) = 8),
          actor_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          actor_client_uid TEXT,
          action_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(action_sha256) = 32),
          PRIMARY KEY(owner_principal_uid, method, idempotency_key),
          FOREIGN KEY(space_uid, board_as_of_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_actions_update
        BEFORE UPDATE ON work_start_prompt_actions BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt action is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_actions_delete
        BEFORE DELETE ON work_start_prompt_actions BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt actions are append-only');
        END;

        CREATE TABLE IF NOT EXISTS work_start_prompt_evaluations (
          owner_principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 2),
          subject_kind INTEGER NOT NULL CHECK(subject_kind IN (1, 2)),
          ask_uid TEXT NOT NULL REFERENCES grant_prompt_asks(ask_uid),
          context BLOB NOT NULL CHECK(length(context) > 0),
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
          evaluator_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluator_revision_sha256) = 32),
          grant_audit_as_of_seq BLOB NOT NULL
            CHECK(length(grant_audit_as_of_seq) = 8),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          principal_authorization_host_uid TEXT NOT NULL,
          principal_authorization_as_of_seq INTEGER NOT NULL
            CHECK(principal_authorization_as_of_seq > 0),
          principal_authorization_as_of_digest BLOB NOT NULL
            CHECK(length(principal_authorization_as_of_digest) = 32),
          subject_principal_source_seq INTEGER NOT NULL
            CHECK(subject_principal_source_seq > 0),
          subject_principal_source_digest BLOB NOT NULL
            CHECK(length(subject_principal_source_digest) = 32),
          evaluation_audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(length(evaluation_audit_seq) = 8),
          evaluation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(evaluation_sha256) = 32),
          PRIMARY KEY(
            owner_principal_uid, method, idempotency_key, ordinal
          ),
          UNIQUE(
            owner_principal_uid, method, idempotency_key, subject_kind
          ),
          FOREIGN KEY(owner_principal_uid, method, idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS work_start_prompt_evaluations_ask
          ON work_start_prompt_evaluations(
            ask_uid, owner_principal_uid, method, idempotency_key
          );
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_evaluations_update
        BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_evaluations_delete
        BEFORE DELETE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluations are append-only');
        END;

        CREATE TABLE IF NOT EXISTS grant_prompt_resolutions (
          ask_uid TEXT PRIMARY KEY REFERENCES grant_prompt_asks(ask_uid),
          outcome_ref TEXT NOT NULL CHECK(
            outcome_ref IN (
              'allow_once', 'allow_time_window', 'allow_always',
              'deny_once', 'deny_always', 'expired'
            )
          ),
          selected_option_key TEXT,
          effective_valid_for_ms INTEGER
            CHECK(
              effective_valid_for_ms IS NULL OR
              effective_valid_for_ms > 0
            ),
          resolved_at BLOB NOT NULL CHECK(length(resolved_at) > 0),
          answering_principal_uid TEXT,
          answering_participant_uid TEXT
            REFERENCES participants(participant_uid),
          answering_client_uid TEXT,
          answer_idempotency_key TEXT,
          answer_request_sha256 BLOB
            CHECK(
              answer_request_sha256 IS NULL OR
              length(answer_request_sha256) = 32
            ),
          answer_response BLOB,
          ask_resolved_space_seq BLOB NOT NULL
            CHECK(length(ask_resolved_space_seq) = 8),
          prompt_resolved_audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(length(prompt_resolved_audit_seq) = 8),
          grant_uid TEXT REFERENCES grants(grant_uid),
          grant_audit_seq BLOB
            REFERENCES grant_audit_records(seq)
            CHECK(grant_audit_seq IS NULL OR length(grant_audit_seq) = 8),
          authorization_method_ref TEXT,
          authorization_assertion_sha256 BLOB
            CHECK(
              authorization_assertion_sha256 IS NULL OR
              length(authorization_assertion_sha256) = 32
            ),
          resolution_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(resolution_sha256) = 32),
          FOREIGN KEY(ask_uid, ask_resolved_space_seq)
            REFERENCES grant_prompt_asks(ask_uid, resolved_space_seq),
          CHECK(
            (outcome_ref = 'allow_time_window') =
            (effective_valid_for_ms IS NOT NULL)
          ),
          CHECK(
            (outcome_ref IN (
              'allow_time_window', 'allow_always', 'deny_always'
            )) = (grant_uid IS NOT NULL)
          ),
          CHECK((grant_uid IS NULL) = (grant_audit_seq IS NULL)),
          CHECK(
            (outcome_ref = 'expired') =
            (answering_principal_uid IS NULL)
          ),
          CHECK(
            (answering_principal_uid IS NULL) =
            (answering_participant_uid IS NULL)
          ),
          CHECK(
            (answering_principal_uid IS NULL) =
            (answer_idempotency_key IS NULL)
          ),
          CHECK(
            (answering_principal_uid IS NULL) =
            (answer_request_sha256 IS NULL)
          ),
          CHECK(
            (answering_principal_uid IS NULL) =
            (answer_response IS NULL)
          )
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_resolutions_update
        BEFORE UPDATE ON grant_prompt_resolutions BEGIN
          SELECT RAISE(ABORT, 'Grant prompt resolution is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_resolutions_delete
        BEFORE DELETE ON grant_prompt_resolutions BEGIN
          SELECT RAISE(ABORT, 'Grant prompt resolutions are append-only');
        END;

        CREATE TABLE IF NOT EXISTS grant_once_authorizations (
          ask_uid TEXT PRIMARY KEY REFERENCES grant_prompt_resolutions(ask_uid),
          owner_principal_uid TEXT NOT NULL,
          owner_method TEXT NOT NULL,
          owner_idempotency_key TEXT NOT NULL,
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          resolution_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(resolution_audit_seq) = 8),
          authorization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(authorization_sha256) = 32),
          state INTEGER NOT NULL CHECK(state IN (1, 2)),
          consumed_work_attempt_uid TEXT
            REFERENCES work_attempts(work_attempt_uid),
          consumed_eligibility_sha256 BLOB
            CHECK(
              consumed_eligibility_sha256 IS NULL OR
              length(consumed_eligibility_sha256) = 32
            ),
          FOREIGN KEY(owner_principal_uid, owner_method, owner_idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            ),
          CHECK(
            (state = 1 AND consumed_work_attempt_uid IS NULL AND
             consumed_eligibility_sha256 IS NULL) OR
            (state = 2 AND consumed_work_attempt_uid IS NOT NULL AND
             consumed_eligibility_sha256 IS NOT NULL)
          )
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS grant_once_authorizations_static_update
        BEFORE UPDATE OF
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256
        ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization identity is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_once_authorizations_consumption_update
        BEFORE UPDATE OF
          state, consumed_work_attempt_uid, consumed_eligibility_sha256
        ON grant_once_authorizations
        WHEN OLD.state != 1 OR NEW.state != 2 OR
             OLD.consumed_work_attempt_uid IS NOT NULL OR
             OLD.consumed_eligibility_sha256 IS NOT NULL OR
             NEW.consumed_work_attempt_uid IS NULL OR
             NEW.consumed_eligibility_sha256 IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization consumes exactly once');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_once_authorizations_delete
        BEFORE DELETE ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorizations are append-only');
        END;

        PRAGMA user_version = 56;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v56 Grant prompt substrate violates foreign keys",
        );
      }
    });
    migrateV56.immediate();
    version = 56;
  }
  if (version < 57) {
    const migrateV57 = database.transaction(() => {
      const eligibilityColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_eligibility)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const eligibilitySchema = database.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'table' AND name = 'work_start_eligibility'`,
      ).get() as { sql: string | null } | null;
      const eligibilitySupportsV3 =
        eligibilitySchema?.sql !== null &&
        eligibilitySchema?.sql !== undefined &&
        /CHECK\s*\(\s*evidence_version\s+IN\s*\(\s*1\s*,\s*2\s*,\s*3\s*\)\s*\)/iu
          .test(eligibilitySchema.sql);
      if (
        !eligibilityColumns.has("prompt_action_sha256") ||
        !eligibilitySupportsV3
      ) {
        database.exec(`
          DROP TRIGGER IF EXISTS work_start_eligibility_v2_insert;
          DROP TRIGGER IF EXISTS work_start_eligibility_update;
          DROP TRIGGER IF EXISTS work_start_eligibility_delete;
          CREATE TABLE work_start_eligibility_v57 (
            work_attempt_uid TEXT PRIMARY KEY
              REFERENCES work_attempts(work_attempt_uid),
            work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
            space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
            method TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            request BLOB NOT NULL CHECK(length(request) > 0),
            request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
            pre_work_item BLOB NOT NULL CHECK(length(pre_work_item) > 0),
            pre_work_item_sha256 BLOB NOT NULL
              CHECK(length(pre_work_item_sha256) = 32),
            actor_context BLOB NOT NULL CHECK(length(actor_context) > 0),
            actor_context_sha256 BLOB NOT NULL
              CHECK(length(actor_context_sha256) = 32),
            actor_response BLOB NOT NULL CHECK(length(actor_response) > 0),
            actor_response_sha256 BLOB NOT NULL
              CHECK(length(actor_response_sha256) = 32),
            execution_context BLOB NOT NULL
              CHECK(length(execution_context) > 0),
            execution_context_sha256 BLOB NOT NULL
              CHECK(length(execution_context_sha256) = 32),
            execution_response BLOB NOT NULL
              CHECK(length(execution_response) > 0),
            execution_response_sha256 BLOB NOT NULL
              CHECK(length(execution_response_sha256) = 32),
            evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
            evaluator_revision_sha256 BLOB NOT NULL
              CHECK(length(evaluator_revision_sha256) = 32),
            grant_audit_as_of_seq BLOB NOT NULL
              CHECK(length(grant_audit_as_of_seq) = 8),
            attempt_board_seq BLOB NOT NULL
              CHECK(length(attempt_board_seq) = 8),
            item_board_seq BLOB NOT NULL CHECK(length(item_board_seq) = 8),
            row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
            evidence_version INTEGER NOT NULL DEFAULT 1
              CHECK(evidence_version IN (1, 2, 3)),
            principal_authorization_host_uid TEXT,
            principal_authorization_as_of_seq INTEGER
              CHECK(
                principal_authorization_as_of_seq IS NULL OR
                principal_authorization_as_of_seq > 0
              ),
            principal_authorization_as_of_digest BLOB
              CHECK(
                principal_authorization_as_of_digest IS NULL OR
                length(principal_authorization_as_of_digest) = 32
              ),
            actor_principal_source_seq INTEGER
              CHECK(
                actor_principal_source_seq IS NULL OR
                actor_principal_source_seq > 0
              ),
            actor_principal_source_digest BLOB
              CHECK(
                actor_principal_source_digest IS NULL OR
                length(actor_principal_source_digest) = 32
              ),
            execution_principal_source_seq INTEGER
              CHECK(
                execution_principal_source_seq IS NULL OR
                execution_principal_source_seq > 0
              ),
            execution_principal_source_digest BLOB
              CHECK(
                execution_principal_source_digest IS NULL OR
                length(execution_principal_source_digest) = 32
              ),
            grant_set_sha256 BLOB
              CHECK(
                grant_set_sha256 IS NULL OR
                length(grant_set_sha256) = 32
              ),
            prompt_action_sha256 BLOB
              REFERENCES work_start_prompt_actions(action_sha256)
              CHECK(
                prompt_action_sha256 IS NULL OR
                length(prompt_action_sha256) = 32
              ),
            actor_once_authorization_sha256 BLOB
              CHECK(
                actor_once_authorization_sha256 IS NULL OR
                length(actor_once_authorization_sha256) = 32
              ),
            execution_once_authorization_sha256 BLOB
              CHECK(
                execution_once_authorization_sha256 IS NULL OR
                length(execution_once_authorization_sha256) = 32
              ),
            UNIQUE(space_uid, attempt_board_seq),
            UNIQUE(space_uid, item_board_seq),
            UNIQUE(prompt_action_sha256),
            FOREIGN KEY(space_uid, attempt_board_seq)
              REFERENCES board_events(space_uid, seq),
            FOREIGN KEY(space_uid, item_board_seq)
              REFERENCES board_events(space_uid, seq)
          ) STRICT;
          INSERT INTO work_start_eligibility_v57(
            work_attempt_uid, work_item_uid, space_uid, method,
            idempotency_key, request, request_sha256,
            pre_work_item, pre_work_item_sha256,
            actor_context, actor_context_sha256,
            actor_response, actor_response_sha256,
            execution_context, execution_context_sha256,
            execution_response, execution_response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, attempt_board_seq, item_board_seq,
            row_sha256, evidence_version,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            actor_principal_source_seq, actor_principal_source_digest,
            execution_principal_source_seq,
            execution_principal_source_digest, grant_set_sha256,
            prompt_action_sha256,
            actor_once_authorization_sha256,
            execution_once_authorization_sha256
          )
          SELECT
            work_attempt_uid, work_item_uid, space_uid, method,
            idempotency_key, request, request_sha256,
            pre_work_item, pre_work_item_sha256,
            actor_context, actor_context_sha256,
            actor_response, actor_response_sha256,
            execution_context, execution_context_sha256,
            execution_response, execution_response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, attempt_board_seq, item_board_seq,
            row_sha256, evidence_version,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            actor_principal_source_seq, actor_principal_source_digest,
            execution_principal_source_seq,
            execution_principal_source_digest, grant_set_sha256,
            NULL, NULL, NULL
          FROM work_start_eligibility;
          DROP TABLE work_start_eligibility;
          ALTER TABLE work_start_eligibility_v57
            RENAME TO work_start_eligibility;
        `);
      }
      database.exec(`
        DROP TRIGGER IF EXISTS work_start_eligibility_v2_insert;
        DROP TRIGGER IF EXISTS work_start_eligibility_update;
        DROP TRIGGER IF EXISTS work_start_eligibility_delete;
        CREATE TRIGGER work_start_eligibility_update
        BEFORE UPDATE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is immutable');
        END;
        CREATE TRIGGER work_start_eligibility_delete
        BEFORE DELETE ON work_start_eligibility BEGIN
          SELECT RAISE(ABORT, 'Work start eligibility is append-only');
        END;
        CREATE TRIGGER work_start_eligibility_v2_insert
        BEFORE INSERT ON work_start_eligibility
        WHEN NEW.evidence_version NOT IN (2, 3) OR
             NEW.principal_authorization_host_uid IS NULL OR
             NEW.principal_authorization_as_of_seq IS NULL OR
             NEW.principal_authorization_as_of_digest IS NULL OR
             NEW.actor_principal_source_seq IS NULL OR
             NEW.actor_principal_source_digest IS NULL OR
             NEW.execution_principal_source_seq IS NULL OR
             NEW.execution_principal_source_digest IS NULL OR
             NEW.grant_set_sha256 IS NULL OR
             (
               NEW.evidence_version = 2 AND
               (
                 NEW.prompt_action_sha256 IS NOT NULL OR
                 NEW.actor_once_authorization_sha256 IS NOT NULL OR
                 NEW.execution_once_authorization_sha256 IS NOT NULL
               )
             ) OR
             (
               NEW.evidence_version = 3 AND
               NEW.prompt_action_sha256 IS NULL
             )
        BEGIN
          SELECT RAISE(
            ABORT,
            'Fresh Work eligibility requires exact Principal and prompt evidence'
          );
        END;
      `);

      const evaluationColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_prompt_evaluations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const [name, declaration] of [
        ["denial", "BLOB"],
        [
          "denial_sha256",
          "BLOB CHECK(denial_sha256 IS NULL OR length(denial_sha256) = 32)",
        ],
        ["error", "BLOB"],
        [
          "error_sha256",
          "BLOB CHECK(error_sha256 IS NULL OR length(error_sha256) = 32)",
        ],
      ] as const) {
        if (!evaluationColumns.has(name)) {
          database.exec(
            `ALTER TABLE work_start_prompt_evaluations
             ADD COLUMN ${name} ${declaration}`,
          );
        }
      }

      const resolutionColumns = new Set(
        (database.query(
          "PRAGMA table_info(grant_prompt_resolutions)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const [name, declaration] of [
        [
          "answer_response_sha256",
          "BLOB CHECK(answer_response_sha256 IS NULL OR length(answer_response_sha256) = 32)",
        ],
        [
          "authorization_subject_sha256",
          "BLOB CHECK(authorization_subject_sha256 IS NULL OR length(authorization_subject_sha256) = 32)",
        ],
        [
          "authorization_security_revision_sha256",
          "BLOB CHECK(authorization_security_revision_sha256 IS NULL OR length(authorization_security_revision_sha256) = 32)",
        ],
      ] as const) {
        if (!resolutionColumns.has(name)) {
          database.exec(
            `ALTER TABLE grant_prompt_resolutions
             ADD COLUMN ${name} ${declaration}`,
          );
        }
      }

      database.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS
          grant_prompt_asks_initial_evaluation
          ON grant_prompt_asks(initial_evaluation_audit_seq);
        CREATE UNIQUE INDEX IF NOT EXISTS
          grant_prompt_resolutions_answer_idempotency
          ON grant_prompt_resolutions(
            answering_principal_uid, answer_idempotency_key
          )
          WHERE answering_principal_uid IS NOT NULL;

        CREATE TRIGGER IF NOT EXISTS
          work_start_prompt_evaluations_v57_insert
        BEFORE INSERT ON work_start_prompt_evaluations
        WHEN NEW.denial IS NULL OR NEW.denial_sha256 IS NULL OR
             NEW.error IS NULL OR NEW.error_sha256 IS NULL
        BEGIN
          SELECT RAISE(
            ABORT,
            'Work Start prompt evaluation requires exact replay payload'
          );
        END;
        CREATE TRIGGER IF NOT EXISTS grant_prompt_resolutions_v57_insert
        BEFORE INSERT ON grant_prompt_resolutions
        WHEN
          (
            NEW.outcome_ref = 'expired' AND
            (
              NEW.selected_option_key IS NOT NULL OR
              NEW.answering_principal_uid IS NOT NULL OR
              NEW.answering_participant_uid IS NOT NULL OR
              NEW.answering_client_uid IS NOT NULL OR
              NEW.answer_idempotency_key IS NOT NULL OR
              NEW.answer_request_sha256 IS NOT NULL OR
              NEW.answer_response IS NOT NULL OR
              NEW.answer_response_sha256 IS NOT NULL
            )
          ) OR
          (
            NEW.outcome_ref != 'expired' AND
            (
              NEW.selected_option_key IS NULL OR
              NEW.selected_option_key != NEW.outcome_ref OR
              NEW.answering_principal_uid IS NULL OR
              NEW.answering_participant_uid IS NULL OR
              NEW.answering_client_uid IS NULL OR
              NEW.answer_idempotency_key IS NULL OR
              NEW.answer_request_sha256 IS NULL OR
              NEW.answer_response IS NULL OR
              NEW.answer_response_sha256 IS NULL
            )
          ) OR
          (
            (
              NEW.authorization_method_ref IS NULL OR
              NEW.authorization_assertion_sha256 IS NULL OR
              NEW.authorization_subject_sha256 IS NULL OR
              NEW.authorization_security_revision_sha256 IS NULL
            ) !=
            (
              NEW.authorization_method_ref IS NULL AND
              NEW.authorization_assertion_sha256 IS NULL AND
              NEW.authorization_subject_sha256 IS NULL AND
              NEW.authorization_security_revision_sha256 IS NULL
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'Grant prompt resolution evidence is invalid');
        END;

        CREATE TABLE IF NOT EXISTS work_start_prompt_refusals (
          owner_principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          ask_uid TEXT NOT NULL REFERENCES grant_prompt_resolutions(ask_uid),
          outcome_ref TEXT NOT NULL CHECK(
            outcome_ref IN (
              'deny_once', 'deny_always', 'expired'
            )
          ),
          resolution_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(resolution_audit_seq) = 8),
          resolved_at BLOB NOT NULL CHECK(length(resolved_at) > 0),
          denial BLOB NOT NULL CHECK(length(denial) > 0),
          denial_sha256 BLOB NOT NULL CHECK(length(denial_sha256) = 32),
          error BLOB NOT NULL CHECK(length(error) > 0),
          error_sha256 BLOB NOT NULL CHECK(length(error_sha256) = 32),
          refusal_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(refusal_sha256) = 32),
          PRIMARY KEY(owner_principal_uid, method, idempotency_key),
          FOREIGN KEY(owner_principal_uid, method, idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS work_start_prompt_refusals_ask
          ON work_start_prompt_refusals(
            ask_uid, owner_principal_uid, method, idempotency_key
          );
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_refusals_update
        BEFORE UPDATE ON work_start_prompt_refusals BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt refusal is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_start_prompt_refusals_delete
        BEFORE DELETE ON work_start_prompt_refusals BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt refusals are append-only');
        END;

        PRAGMA user_version = 57;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v57 Grant prompt activation substrate violates foreign keys",
        );
      }
    });
    migrateV57.immediate();
    version = 57;
  }
  if (version < 58) {
    const migrateV58 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_v57_insert;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_v58_insert;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_update;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_delete;
        CREATE TABLE work_start_prompt_evaluations_v58 (
          owner_principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 2),
          subject_kind INTEGER NOT NULL CHECK(subject_kind IN (1, 2)),
          ask_uid TEXT REFERENCES grant_prompt_asks(ask_uid),
          context BLOB NOT NULL CHECK(length(context) > 0),
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
          evaluator_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluator_revision_sha256) = 32),
          grant_audit_as_of_seq BLOB NOT NULL
            CHECK(length(grant_audit_as_of_seq) = 8),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          principal_authorization_host_uid TEXT NOT NULL,
          principal_authorization_as_of_seq INTEGER NOT NULL
            CHECK(principal_authorization_as_of_seq > 0),
          principal_authorization_as_of_digest BLOB NOT NULL
            CHECK(length(principal_authorization_as_of_digest) = 32),
          subject_principal_source_seq INTEGER NOT NULL
            CHECK(subject_principal_source_seq > 0),
          subject_principal_source_digest BLOB NOT NULL
            CHECK(length(subject_principal_source_digest) = 32),
          evaluation_audit_seq BLOB UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(
              evaluation_audit_seq IS NULL OR
              length(evaluation_audit_seq) = 8
            ),
          evaluation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(evaluation_sha256) = 32),
          denial BLOB,
          denial_sha256 BLOB
            CHECK(
              denial_sha256 IS NULL OR length(denial_sha256) = 32
            ),
          error BLOB,
          error_sha256 BLOB
            CHECK(error_sha256 IS NULL OR length(error_sha256) = 32),
          PRIMARY KEY(
            owner_principal_uid, method, idempotency_key, ordinal
          ),
          UNIQUE(
            owner_principal_uid, method, idempotency_key, subject_kind
          ),
          FOREIGN KEY(owner_principal_uid, method, idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            )
        ) STRICT, WITHOUT ROWID;
        INSERT INTO work_start_prompt_evaluations_v58(
          owner_principal_uid, method, idempotency_key,
          ordinal, subject_kind, ask_uid,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          evaluation_audit_seq, evaluation_sha256,
          denial, denial_sha256, error, error_sha256
        )
        SELECT
          owner_principal_uid, method, idempotency_key,
          ordinal, subject_kind, ask_uid,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          evaluation_audit_seq, evaluation_sha256,
          denial, denial_sha256, error, error_sha256
        FROM work_start_prompt_evaluations;
        DROP TABLE work_start_prompt_evaluations;
        ALTER TABLE work_start_prompt_evaluations_v58
          RENAME TO work_start_prompt_evaluations;
        CREATE INDEX work_start_prompt_evaluations_ask
          ON work_start_prompt_evaluations(
            ask_uid, owner_principal_uid, method, idempotency_key
          );
        CREATE TRIGGER work_start_prompt_evaluations_update
        BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
        END;
        CREATE TRIGGER work_start_prompt_evaluations_delete
        BEFORE DELETE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluations are append-only');
        END;
        CREATE TRIGGER work_start_prompt_evaluations_v58_insert
        BEFORE INSERT ON work_start_prompt_evaluations
        WHEN
          (
            NEW.ask_uid IS NULL AND
            (
              NEW.evaluation_audit_seq IS NOT NULL OR
              NEW.denial IS NOT NULL OR
              NEW.denial_sha256 IS NOT NULL OR
              NEW.error IS NOT NULL OR
              NEW.error_sha256 IS NOT NULL
            )
          ) OR
          (
            NEW.ask_uid IS NOT NULL AND
            (
              NEW.evaluation_audit_seq IS NULL OR
              NEW.denial IS NULL OR length(NEW.denial) = 0 OR
              NEW.denial_sha256 IS NULL OR
              NEW.error IS NULL OR length(NEW.error) = 0 OR
              NEW.error_sha256 IS NULL
            )
          )
        BEGIN
          SELECT RAISE(
            ABORT,
            'Work Start prompt evaluation stage evidence is invalid'
          );
        END;

        DROP TRIGGER IF EXISTS grant_prompt_resolutions_v57_insert;
        DROP TRIGGER IF EXISTS grant_prompt_resolutions_v58_insert;
        CREATE TRIGGER grant_prompt_resolutions_v58_insert
        BEFORE INSERT ON grant_prompt_resolutions
        WHEN
          (
            NEW.outcome_ref = 'expired' AND
            (
              NEW.selected_option_key IS NOT NULL OR
              NEW.answering_principal_uid IS NOT NULL OR
              NEW.answering_participant_uid IS NOT NULL OR
              NEW.answering_client_uid IS NOT NULL OR
              NEW.answer_idempotency_key IS NOT NULL OR
              NEW.answer_request_sha256 IS NOT NULL OR
              NEW.answer_response IS NOT NULL OR
              NEW.answer_response_sha256 IS NOT NULL
            )
          ) OR
          (
            NEW.outcome_ref != 'expired' AND
            (
              NEW.selected_option_key IS NULL OR
              NEW.selected_option_key != NEW.outcome_ref OR
              NEW.answering_principal_uid IS NULL OR
              NEW.answering_participant_uid IS NULL OR
              NEW.answer_idempotency_key IS NULL OR
              NEW.answer_request_sha256 IS NULL OR
              NEW.answer_response IS NULL OR
              NEW.answer_response_sha256 IS NULL
            )
          ) OR
          (
            (
              NEW.authorization_method_ref IS NULL OR
              NEW.authorization_assertion_sha256 IS NULL OR
              NEW.authorization_subject_sha256 IS NULL OR
              NEW.authorization_security_revision_sha256 IS NULL
            ) !=
            (
              NEW.authorization_method_ref IS NULL AND
              NEW.authorization_assertion_sha256 IS NULL AND
              NEW.authorization_subject_sha256 IS NULL AND
              NEW.authorization_security_revision_sha256 IS NULL
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'Grant prompt resolution evidence is invalid');
        END;
        PRAGMA user_version = 58;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v58 Grant prompt evidence repair violates foreign keys",
        );
      }
    });
    migrateV58.immediate();
    version = 58;
  }
  if (version < 59) {
    const migrateV59 = database.transaction(() => {
      const evaluationColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_prompt_evaluations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const authorizationColumns = new Set(
        (database.query(
          "PRAGMA table_info(grant_once_authorizations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const migratedEvaluationIndex = evaluationColumns.has(
          "evaluation_index",
        )
        ? "evaluation_index"
        : "1";
      const migratedOnceAuthorization = evaluationColumns.has(
          "once_authorization_sha256",
        )
        ? "once_authorization_sha256"
        : "NULL";
      const migratedRetiredDenial = authorizationColumns.has(
          "retired_denial_sha256",
        )
        ? "retired_denial_sha256"
        : "NULL";
      const denialColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_denials)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const [name, declaration] of [
        [
          "evidence_version",
          "INTEGER NOT NULL DEFAULT 1 CHECK(evidence_version IN (1, 2))",
        ],
        [
          "prompt_action_sha256",
          "BLOB REFERENCES work_start_prompt_actions(action_sha256) CHECK(prompt_action_sha256 IS NULL OR length(prompt_action_sha256) = 32)",
        ],
        [
          "actor_once_authorization_sha256",
          "BLOB CHECK(actor_once_authorization_sha256 IS NULL OR length(actor_once_authorization_sha256) = 32)",
        ],
        [
          "execution_once_authorization_sha256",
          "BLOB CHECK(execution_once_authorization_sha256 IS NULL OR length(execution_once_authorization_sha256) = 32)",
        ],
      ] as const) {
        if (!denialColumns.has(name)) {
          database.exec(
            `ALTER TABLE work_start_denials ADD COLUMN ${name} ${declaration}`,
          );
        }
      }
      database.exec(`
        DROP INDEX IF EXISTS work_start_prompt_evaluations_ask;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_v58_insert;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_update;
        DROP TRIGGER IF EXISTS work_start_prompt_evaluations_delete;
        CREATE TABLE work_start_prompt_evaluations_v59 (
          owner_principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          evaluation_index INTEGER NOT NULL CHECK(evaluation_index > 0),
          ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 2),
          subject_kind INTEGER NOT NULL CHECK(subject_kind IN (1, 2)),
          ask_uid TEXT REFERENCES grant_prompt_asks(ask_uid),
          context BLOB NOT NULL CHECK(length(context) > 0),
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          evaluated_at BLOB NOT NULL CHECK(length(evaluated_at) > 0),
          evaluator_revision_sha256 BLOB NOT NULL
            CHECK(length(evaluator_revision_sha256) = 32),
          grant_audit_as_of_seq BLOB NOT NULL
            CHECK(length(grant_audit_as_of_seq) = 8),
          grant_set_sha256 BLOB NOT NULL CHECK(length(grant_set_sha256) = 32),
          principal_authorization_host_uid TEXT NOT NULL,
          principal_authorization_as_of_seq INTEGER NOT NULL
            CHECK(principal_authorization_as_of_seq > 0),
          principal_authorization_as_of_digest BLOB NOT NULL
            CHECK(length(principal_authorization_as_of_digest) = 32),
          subject_principal_source_seq INTEGER NOT NULL
            CHECK(subject_principal_source_seq > 0),
          subject_principal_source_digest BLOB NOT NULL
            CHECK(length(subject_principal_source_digest) = 32),
          evaluation_audit_seq BLOB UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(
              evaluation_audit_seq IS NULL OR
              length(evaluation_audit_seq) = 8
            ),
          once_authorization_sha256 BLOB
            CHECK(
              once_authorization_sha256 IS NULL OR
              length(once_authorization_sha256) = 32
            ),
          evaluation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(evaluation_sha256) = 32),
          denial BLOB,
          denial_sha256 BLOB
            CHECK(
              denial_sha256 IS NULL OR length(denial_sha256) = 32
            ),
          error BLOB,
          error_sha256 BLOB
            CHECK(error_sha256 IS NULL OR length(error_sha256) = 32),
          PRIMARY KEY(
            owner_principal_uid, method, idempotency_key,
            evaluation_index, ordinal
          ),
          UNIQUE(
            owner_principal_uid, method, idempotency_key,
            evaluation_index, subject_kind
          ),
          FOREIGN KEY(owner_principal_uid, method, idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            )
        ) STRICT, WITHOUT ROWID;
        INSERT INTO work_start_prompt_evaluations_v59(
          owner_principal_uid, method, idempotency_key,
          evaluation_index, ordinal, subject_kind, ask_uid,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          evaluation_audit_seq, once_authorization_sha256,
          evaluation_sha256,
          denial, denial_sha256, error, error_sha256
        )
        SELECT
          owner_principal_uid, method, idempotency_key,
          ${migratedEvaluationIndex}, ordinal, subject_kind, ask_uid,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          evaluation_audit_seq, ${migratedOnceAuthorization},
          evaluation_sha256,
          denial, denial_sha256, error, error_sha256
        FROM work_start_prompt_evaluations;
        DROP TABLE work_start_prompt_evaluations;
        ALTER TABLE work_start_prompt_evaluations_v59
          RENAME TO work_start_prompt_evaluations;
        CREATE INDEX work_start_prompt_evaluations_ask
          ON work_start_prompt_evaluations(
            ask_uid, owner_principal_uid, method, idempotency_key,
            evaluation_index
          );
        CREATE TRIGGER work_start_prompt_evaluations_update
        BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
        END;
        CREATE TRIGGER work_start_prompt_evaluations_delete
        BEFORE DELETE ON work_start_prompt_evaluations BEGIN
          SELECT RAISE(ABORT, 'Work Start prompt evaluations are append-only');
        END;
        CREATE TRIGGER work_start_prompt_evaluations_v59_insert
        BEFORE INSERT ON work_start_prompt_evaluations
        WHEN
          (
            NEW.ask_uid IS NULL AND
            (
              NEW.evaluation_audit_seq IS NOT NULL OR
              NEW.denial IS NOT NULL OR
              NEW.denial_sha256 IS NOT NULL OR
              NEW.error IS NOT NULL OR
              NEW.error_sha256 IS NOT NULL
            )
          ) OR
          (
            NEW.ask_uid IS NOT NULL AND
            (
              NEW.once_authorization_sha256 IS NOT NULL OR
              NEW.evaluation_audit_seq IS NULL OR
              NEW.denial IS NULL OR length(NEW.denial) = 0 OR
              NEW.denial_sha256 IS NULL OR
              NEW.error IS NULL OR length(NEW.error) = 0 OR
              NEW.error_sha256 IS NULL
            )
          )
        BEGIN
          SELECT RAISE(
            ABORT,
            'Work Start prompt evaluation stage evidence is invalid'
          );
        END;

        DROP TRIGGER IF EXISTS grant_once_authorizations_static_update;
        DROP TRIGGER IF EXISTS grant_once_authorizations_consumption_update;
        DROP TRIGGER IF EXISTS grant_once_authorizations_state_update;
        DROP TRIGGER IF EXISTS grant_once_authorizations_delete;
        CREATE TABLE grant_once_authorizations_v59 (
          ask_uid TEXT PRIMARY KEY REFERENCES grant_prompt_resolutions(ask_uid),
          owner_principal_uid TEXT NOT NULL,
          owner_method TEXT NOT NULL,
          owner_idempotency_key TEXT NOT NULL,
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          resolution_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(resolution_audit_seq) = 8),
          authorization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(authorization_sha256) = 32),
          state INTEGER NOT NULL CHECK(state IN (1, 2, 3)),
          consumed_work_attempt_uid TEXT
            REFERENCES work_attempts(work_attempt_uid),
          consumed_eligibility_sha256 BLOB
            CHECK(
              consumed_eligibility_sha256 IS NULL OR
              length(consumed_eligibility_sha256) = 32
            ),
          retired_denial_sha256 BLOB
            CHECK(
              retired_denial_sha256 IS NULL OR
              length(retired_denial_sha256) = 32
            ),
          FOREIGN KEY(owner_principal_uid, owner_method, owner_idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            ),
          CHECK(
            (
              state = 1 AND
              consumed_work_attempt_uid IS NULL AND
              consumed_eligibility_sha256 IS NULL AND
              retired_denial_sha256 IS NULL
            ) OR (
              state = 2 AND
              consumed_work_attempt_uid IS NOT NULL AND
              consumed_eligibility_sha256 IS NOT NULL AND
              retired_denial_sha256 IS NULL
            ) OR (
              state = 3 AND
              consumed_work_attempt_uid IS NULL AND
              consumed_eligibility_sha256 IS NULL AND
              retired_denial_sha256 IS NOT NULL
            )
          )
        ) STRICT;
        INSERT INTO grant_once_authorizations_v59(
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256, state,
          consumed_work_attempt_uid, consumed_eligibility_sha256,
          retired_denial_sha256
        )
        SELECT
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256, state,
          consumed_work_attempt_uid, consumed_eligibility_sha256,
          ${migratedRetiredDenial}
        FROM grant_once_authorizations;
        DROP TABLE grant_once_authorizations;
        ALTER TABLE grant_once_authorizations_v59
          RENAME TO grant_once_authorizations;
        CREATE TRIGGER grant_once_authorizations_static_update
        BEFORE UPDATE OF
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256
        ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization identity is immutable');
        END;
        CREATE TRIGGER grant_once_authorizations_state_update
        BEFORE UPDATE OF
          state, consumed_work_attempt_uid, consumed_eligibility_sha256,
          retired_denial_sha256
        ON grant_once_authorizations
        WHEN OLD.state != 1 OR
          NOT (
            (
              NEW.state = 2 AND
              OLD.consumed_work_attempt_uid IS NULL AND
              OLD.consumed_eligibility_sha256 IS NULL AND
              OLD.retired_terminal_kind IS NULL AND
              OLD.retired_terminal_sha256 IS NULL AND
              NEW.consumed_work_attempt_uid IS NOT NULL AND
              NEW.consumed_eligibility_sha256 IS NOT NULL AND
              NEW.retired_terminal_kind IS NULL AND
              NEW.retired_terminal_sha256 IS NULL
            ) OR (
              NEW.state = 3 AND
              OLD.consumed_work_attempt_uid IS NULL AND
              OLD.consumed_eligibility_sha256 IS NULL AND
              OLD.retired_terminal_kind IS NULL AND
              OLD.retired_terminal_sha256 IS NULL AND
              NEW.consumed_work_attempt_uid IS NULL AND
              NEW.consumed_eligibility_sha256 IS NULL AND
              NEW.retired_terminal_kind IN (1, 2) AND
              NEW.retired_terminal_sha256 IS NOT NULL
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization resolves exactly once');
        END;
        CREATE TRIGGER grant_once_authorizations_delete
        BEFORE DELETE ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorizations are append-only');
        END;

        DROP TRIGGER IF EXISTS work_start_denials_v59_insert;
        CREATE TRIGGER work_start_denials_v59_insert
        BEFORE INSERT ON work_start_denials
        WHEN
          (
            NEW.evidence_version = 1 AND
            (
              NEW.prompt_action_sha256 IS NOT NULL OR
              NEW.actor_once_authorization_sha256 IS NOT NULL OR
              NEW.execution_once_authorization_sha256 IS NOT NULL
            )
          ) OR
          (
            NEW.evidence_version = 2 AND
            NEW.prompt_action_sha256 IS NULL
          )
        BEGIN
          SELECT RAISE(
            ABORT,
            'Work Start denial prompt evidence is invalid'
          );
        END;
        PRAGMA user_version = 59;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v59 Grant prompt retry evidence violates foreign keys",
        );
      }
    });
    migrateV59.immediate();
    version = 59;
  }
  if (version < 60) {
    const migrateV60 = database.transaction(() => {
      const authorizationColumns = new Set(
        (database.query(
          "PRAGMA table_info(grant_once_authorizations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      const migratedRetiredKind =
        authorizationColumns.has("retired_terminal_kind")
          ? "retired_terminal_kind"
          : `CASE
            WHEN retired_denial_sha256 IS NULL THEN NULL
            ELSE 1
          END`;
      const migratedRetiredDigest =
        authorizationColumns.has("retired_terminal_sha256")
          ? "retired_terminal_sha256"
          : "retired_denial_sha256";
      database.exec(`
        DROP TRIGGER IF EXISTS grant_once_authorizations_static_update;
        DROP TRIGGER IF EXISTS grant_once_authorizations_state_update;
        DROP TRIGGER IF EXISTS grant_once_authorizations_delete;
        CREATE TABLE grant_once_authorizations_v60 (
          ask_uid TEXT PRIMARY KEY REFERENCES grant_prompt_resolutions(ask_uid),
          owner_principal_uid TEXT NOT NULL,
          owner_method TEXT NOT NULL,
          owner_idempotency_key TEXT NOT NULL,
          context_sha256 BLOB NOT NULL CHECK(length(context_sha256) = 32),
          resolution_audit_seq BLOB NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(resolution_audit_seq) = 8),
          authorization_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(authorization_sha256) = 32),
          state INTEGER NOT NULL CHECK(state IN (1, 2, 3)),
          consumed_work_attempt_uid TEXT
            REFERENCES work_attempts(work_attempt_uid),
          consumed_eligibility_sha256 BLOB
            CHECK(
              consumed_eligibility_sha256 IS NULL OR
              length(consumed_eligibility_sha256) = 32
            ),
          retired_terminal_kind INTEGER
            CHECK(
              retired_terminal_kind IS NULL OR
              retired_terminal_kind IN (1, 2)
            ),
          retired_terminal_sha256 BLOB
            CHECK(
              retired_terminal_sha256 IS NULL OR
              length(retired_terminal_sha256) = 32
            ),
          FOREIGN KEY(owner_principal_uid, owner_method, owner_idempotency_key)
            REFERENCES work_start_prompt_actions(
              owner_principal_uid, method, idempotency_key
            ),
          CHECK(
            (
              state = 1 AND
              consumed_work_attempt_uid IS NULL AND
              consumed_eligibility_sha256 IS NULL AND
              retired_terminal_kind IS NULL AND
              retired_terminal_sha256 IS NULL
            ) OR (
              state = 2 AND
              consumed_work_attempt_uid IS NOT NULL AND
              consumed_eligibility_sha256 IS NOT NULL AND
              retired_terminal_kind IS NULL AND
              retired_terminal_sha256 IS NULL
            ) OR (
              state = 3 AND
              consumed_work_attempt_uid IS NULL AND
              consumed_eligibility_sha256 IS NULL AND
              retired_terminal_kind IN (1, 2) AND
              retired_terminal_sha256 IS NOT NULL
            )
          )
        ) STRICT;
        INSERT INTO grant_once_authorizations_v60(
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256, state,
          consumed_work_attempt_uid, consumed_eligibility_sha256,
          retired_terminal_kind, retired_terminal_sha256
        )
        SELECT
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256, state,
          consumed_work_attempt_uid, consumed_eligibility_sha256,
          ${migratedRetiredKind}, ${migratedRetiredDigest}
        FROM grant_once_authorizations;
        DROP TABLE grant_once_authorizations;
        ALTER TABLE grant_once_authorizations_v60
          RENAME TO grant_once_authorizations;
        CREATE TRIGGER grant_once_authorizations_static_update
        BEFORE UPDATE OF
          ask_uid, owner_principal_uid, owner_method,
          owner_idempotency_key, context_sha256,
          resolution_audit_seq, authorization_sha256
        ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization identity is immutable');
        END;
        CREATE TRIGGER grant_once_authorizations_state_update
        BEFORE UPDATE OF
          state, consumed_work_attempt_uid, consumed_eligibility_sha256,
          retired_terminal_kind, retired_terminal_sha256
        ON grant_once_authorizations
        WHEN OLD.state != 1 OR
          NOT (
            (
              NEW.state = 2 AND
              OLD.consumed_work_attempt_uid IS NULL AND
              OLD.consumed_eligibility_sha256 IS NULL AND
              OLD.retired_terminal_kind IS NULL AND
              OLD.retired_terminal_sha256 IS NULL AND
              NEW.consumed_work_attempt_uid IS NOT NULL AND
              NEW.consumed_eligibility_sha256 IS NOT NULL AND
              NEW.retired_terminal_kind IS NULL AND
              NEW.retired_terminal_sha256 IS NULL
            ) OR (
              NEW.state = 3 AND
              OLD.consumed_work_attempt_uid IS NULL AND
              OLD.consumed_eligibility_sha256 IS NULL AND
              OLD.retired_terminal_kind IS NULL AND
              OLD.retired_terminal_sha256 IS NULL AND
              NEW.consumed_work_attempt_uid IS NULL AND
              NEW.consumed_eligibility_sha256 IS NULL AND
              NEW.retired_terminal_kind IN (1, 2) AND
              NEW.retired_terminal_sha256 IS NOT NULL
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'Grant once authorization resolves exactly once');
        END;
        CREATE TRIGGER grant_once_authorizations_delete
        BEFORE DELETE ON grant_once_authorizations BEGIN
          SELECT RAISE(ABORT, 'Grant once authorizations are append-only');
        END;
        PRAGMA user_version = 60;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v60 Grant once retirement evidence violates foreign keys",
        );
      }
    });
    migrateV60.immediate();
    version = 60;
  }
  if (version < 61) {
    const migrateV61 = database.transaction(() => {
      database.exec(`
        CREATE TABLE pending_ask_capacity (
          ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid)
        ) STRICT;
        CREATE INDEX pending_ask_capacity_space
          ON pending_ask_capacity(space_uid, ask_uid);
        CREATE TRIGGER pending_ask_capacity_update
        BEFORE UPDATE ON pending_ask_capacity BEGIN
          SELECT RAISE(ABORT, 'Pending Ask capacity identity is immutable');
        END;
      `);
      const asks = database.query(
        "SELECT ask_uid, space_uid, message FROM asks ORDER BY ask_uid",
      ).all() as Array<{
        ask_uid: string;
        space_uid: string;
        message: SQLiteBlob;
      }>;
      for (const row of asks) {
        const ask = decodeStoredCanonical(
          AskSchema,
          row.message,
          "stored Ask is invalid during schema v61 migration",
        );
        if (ask.askUid !== row.ask_uid || ask.spaceUid !== row.space_uid) {
          throw new DurableLedgerInvariantError(
            "schema v61 Ask capacity identity is inconsistent",
          );
        }
        if (ask.state === AskState.PENDING) {
          database.query(
            `INSERT INTO pending_ask_capacity(ask_uid, space_uid)
             VALUES (?, ?)`,
          ).run(row.ask_uid, row.space_uid);
        }
      }
      database.exec("PRAGMA user_version = 61");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v61 pending Ask capacity violates foreign keys",
        );
      }
    });
    migrateV61.immediate();
    version = 61;
  }
  if (version < 62) {
    const migrateV62 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_turn_ask_bindings (
          ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              length(worker_generation) = 8 AND
              worker_generation != zeroblob(8)
            ),
          agent_session_uid TEXT NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          asking_participant_uid TEXT NOT NULL
            REFERENCES participants(participant_uid),
          acknowledged_progress_seq BLOB NOT NULL
            CHECK(length(acknowledged_progress_seq) = 8),
          request_idempotency_key TEXT NOT NULL
            CHECK(length(request_idempotency_key) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          materialized_context_sha256 BLOB NOT NULL
            CHECK(length(materialized_context_sha256) = 32),
          raised_space_ledger_seq BLOB NOT NULL
            CHECK(length(raised_space_ledger_seq) = 8),
          raised_envelope_sha256 BLOB NOT NULL
            CHECK(length(raised_envelope_sha256) = 32),
          runtime_binding_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(runtime_binding_sha256) = 32),
          raised_at BLOB NOT NULL CHECK(length(raised_at) > 0),
          UNIQUE(execution_lease_uid, request_idempotency_key),
          FOREIGN KEY(space_uid, raised_space_ledger_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS agent_turn_ask_bindings_session
          ON agent_turn_ask_bindings(
            agent_session_uid, raised_space_ledger_seq, ask_uid
          );
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_bindings_update
        BEFORE UPDATE ON agent_turn_ask_bindings BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask bindings are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_bindings_delete
        BEFORE DELETE ON agent_turn_ask_bindings BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask bindings are append-only');
        END;

        CREATE TABLE IF NOT EXISTS active_agent_turn_asks (
          agent_session_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          ask_uid TEXT UNIQUE NOT NULL
            REFERENCES agent_turn_ask_bindings(ask_uid),
          execution_lease_uid TEXT UNIQUE NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          turn_uid TEXT UNIQUE NOT NULL REFERENCES turns(turn_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS active_agent_turn_asks_space_thread
          ON active_agent_turn_asks(space_uid, thread_uid, ask_uid);
        CREATE TRIGGER IF NOT EXISTS active_agent_turn_asks_update
        BEFORE UPDATE ON active_agent_turn_asks BEGIN
          SELECT RAISE(ABORT, 'Active Agent-Turn Ask ownership is immutable');
        END;

        PRAGMA user_version = 62;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v62 Agent-Turn Ask binding violates foreign keys",
        );
      }
    });
    migrateV62.immediate();
    version = 62;
  }
  if (version < 63) {
    const migrateV63 = database.transaction(() => {
      const interruptionColumns = database.query(
        "PRAGMA table_info(execution_lease_interruptions)",
      ).all() as Array<{ name: string }>;
      if (
        !interruptionColumns.some(({ name }) =>
          name === "retired_agent_turn_ask_uid"
        )
      ) {
        database.exec(`
          ALTER TABLE execution_lease_interruptions
            ADD COLUMN retired_agent_turn_ask_uid TEXT
              REFERENCES agent_turn_ask_bindings(ask_uid)
        `);
      }
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_interruption_retired_ask_update
        BEFORE UPDATE OF retired_agent_turn_ask_uid
        ON execution_lease_interruptions BEGIN
          SELECT RAISE(ABORT, 'Retired Agent-Turn Ask interruption ownership is immutable');
        END;

        CREATE TABLE IF NOT EXISTS agent_turn_ask_prepared_resolutions (
          ask_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_ask_bindings(ask_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              length(worker_generation) = 8 AND
              worker_generation != zeroblob(8)
            ),
          state INTEGER NOT NULL CHECK(state IN (2, 3, 4)),
          envelope_participant_uid TEXT
            REFERENCES participants(participant_uid),
          resolution_sha256 BLOB NOT NULL CHECK(length(resolution_sha256) = 32),
          resolution BLOB NOT NULL CHECK(length(resolution) > 0),
          committed_mode INTEGER NOT NULL CHECK(committed_mode = 1),
          candidate_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(candidate_sha256) = 32),
          delivery_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(delivery_sha256) = 32),
          prepared_sha256 BLOB NOT NULL CHECK(length(prepared_sha256) = 32),
          prepared BLOB NOT NULL CHECK(length(prepared) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          prepared_at BLOB NOT NULL CHECK(length(prepared_at) > 0),
          UNIQUE(ask_uid, execution_lease_uid, worker_generation)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS agent_turn_ask_prepared_delivery
          ON agent_turn_ask_prepared_resolutions(
            execution_lease_uid, worker_generation, delivery_sha256
          );
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_prepared_resolutions_update
        BEFORE UPDATE ON agent_turn_ask_prepared_resolutions BEGIN
          SELECT RAISE(ABORT, 'Prepared Agent-Turn Ask resolutions are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_prepared_resolutions_delete
        BEFORE DELETE ON agent_turn_ask_prepared_resolutions BEGIN
          SELECT RAISE(ABORT, 'Prepared Agent-Turn Ask resolutions are append-only');
        END;

        CREATE TABLE IF NOT EXISTS agent_turn_ask_resolution_receipts (
          ask_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_ask_prepared_resolutions(ask_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              length(worker_generation) = 8 AND
              worker_generation != zeroblob(8)
            ),
          request_idempotency_key TEXT NOT NULL
            CHECK(length(request_idempotency_key) > 0),
          delivery_sha256 BLOB NOT NULL CHECK(length(delivery_sha256) = 32),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response_sha256 BLOB NOT NULL CHECK(length(response_sha256) = 32),
          response BLOB NOT NULL CHECK(length(response) > 0),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          resolved_space_ledger_seq BLOB NOT NULL
            CHECK(length(resolved_space_ledger_seq) = 8),
          resolved_envelope_sha256 BLOB NOT NULL
            CHECK(length(resolved_envelope_sha256) = 32),
          acknowledged_at BLOB NOT NULL CHECK(length(acknowledged_at) > 0),
          receipt_sha256 BLOB NOT NULL UNIQUE CHECK(length(receipt_sha256) = 32),
          UNIQUE(
            execution_lease_uid, worker_generation, request_idempotency_key
          ),
          FOREIGN KEY(space_uid, resolved_space_ledger_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_resolution_receipts_update
        BEFORE UPDATE ON agent_turn_ask_resolution_receipts BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask resolution receipts are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_resolution_receipts_delete
        BEFORE DELETE ON agent_turn_ask_resolution_receipts BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask resolution receipts are append-only');
        END;

        PRAGMA user_version = 63;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v63 Agent-Turn Ask resolution journals violate foreign keys",
        );
      }
    });
    migrateV63.immediate();
    version = 63;
  }
  if (version < 64) {
    const migrateV64 = database.transaction(() => {
      const interruptionColumns = database.query(
        "PRAGMA table_info(execution_lease_interruptions)",
      ).all() as Array<{ name: string }>;
      if (
        !interruptionColumns.some(({ name }) =>
          name === "retired_agent_turn_ask_uid"
        )
      ) {
        database.exec(`
          ALTER TABLE execution_lease_interruptions
            ADD COLUMN retired_agent_turn_ask_uid TEXT
              REFERENCES agent_turn_ask_bindings(ask_uid)
        `);
      }
      database.exec(`
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_interruption_retired_ask_update
        BEFORE UPDATE OF retired_agent_turn_ask_uid
        ON execution_lease_interruptions BEGIN
          SELECT RAISE(ABORT, 'Retired Agent-Turn Ask interruption ownership is immutable');
        END;

        CREATE TABLE IF NOT EXISTS agent_turn_ask_session_loss_receipts (
          ask_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_ask_bindings(ask_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              length(worker_generation) = 8 AND
              worker_generation != zeroblob(8)
            ),
          runtime_binding_sha256 BLOB NOT NULL
            CHECK(length(runtime_binding_sha256) = 32),
          native_proof BLOB NOT NULL CHECK(length(native_proof) > 0),
          native_proof_sha256 BLOB NOT NULL
            CHECK(length(native_proof_sha256) = 32),
          error_sha256 BLOB NOT NULL CHECK(length(error_sha256) = 32),
          idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) > 0),
          disposition INTEGER NOT NULL CHECK(disposition IN (1, 2)),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          resolved_space_ledger_seq BLOB NOT NULL
            CHECK(length(resolved_space_ledger_seq) = 8),
          resolved_envelope_sha256 BLOB NOT NULL
            CHECK(length(resolved_envelope_sha256) = 32),
          observed_at BLOB NOT NULL CHECK(length(observed_at) > 0),
          recorded_at BLOB NOT NULL CHECK(length(recorded_at) > 0),
          agent_session BLOB NOT NULL CHECK(length(agent_session) > 0),
          turn BLOB NOT NULL CHECK(length(turn) > 0),
          lease_state INTEGER NOT NULL CHECK(lease_state IN (3, 4)),
          attention_sequence BLOB NOT NULL
            CHECK(length(attention_sequence) = 8),
          receipt_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(receipt_sha256) = 32),
          UNIQUE(
            execution_lease_uid, worker_generation, idempotency_key
          ),
          FOREIGN KEY(space_uid, resolved_space_ledger_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_session_loss_receipts_update
        BEFORE UPDATE ON agent_turn_ask_session_loss_receipts BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask session-loss receipts are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS agent_turn_ask_session_loss_receipts_delete
        BEFORE DELETE ON agent_turn_ask_session_loss_receipts BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask session-loss receipts are append-only');
        END;

        PRAGMA user_version = 64;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v64 Agent-Turn Ask session-loss journal violates foreign keys",
        );
      }
    });
    migrateV64.immediate();
    version = 64;
  }
  if (version < 65) {
    const migrateV65 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_turn_ask_resolution_sources (
          ask_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_turn_ask_prepared_resolutions(ask_uid),
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          worker_generation BLOB NOT NULL
            REFERENCES execution_lease_worker_generations(worker_generation)
            CHECK(
              length(worker_generation) = 8 AND
              worker_generation != zeroblob(8)
            ),
          runtime_binding_sha256 BLOB NOT NULL
            CHECK(length(runtime_binding_sha256) = 32),
          source_kind INTEGER NOT NULL CHECK(source_kind IN (1, 2, 3, 4)),
          source_session_uid TEXT,
          source_principal_uid TEXT,
          source_participant_uid TEXT
            REFERENCES participants(participant_uid),
          source_client_uid TEXT,
          source_method TEXT,
          source_idempotency_key TEXT,
          source_request_sha256 BLOB CHECK(
            source_request_sha256 IS NULL OR
            length(source_request_sha256) = 32
          ),
          source_request BLOB,
          expiry_schedule_sha256 BLOB CHECK(
            expiry_schedule_sha256 IS NULL OR
            length(expiry_schedule_sha256) = 32
          ),
          candidate_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(candidate_sha256) = 32),
          source_at BLOB NOT NULL CHECK(length(source_at) > 0),
          source_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(source_sha256) = 32),
          UNIQUE(ask_uid, execution_lease_uid, worker_generation),
          CHECK(
            source_kind != 1 OR (
              source_session_uid IS NOT NULL AND
              length(source_session_uid) > 0 AND
              source_principal_uid IS NOT NULL AND
              length(source_principal_uid) > 0 AND
              source_participant_uid IS NOT NULL AND
              length(source_participant_uid) > 0 AND
              (source_client_uid IS NULL OR length(source_client_uid) > 0) AND
              source_method IS NOT NULL AND
              length(source_method) > 0 AND
              source_idempotency_key IS NOT NULL AND
              length(source_idempotency_key) > 0 AND
              source_request_sha256 IS NOT NULL AND
              source_request IS NOT NULL AND length(source_request) > 0 AND
              expiry_schedule_sha256 IS NULL
            )
          ),
          CHECK(
            source_kind != 2 OR (
              source_session_uid IS NULL AND
              source_principal_uid IS NULL AND
              source_participant_uid IS NULL AND
              source_client_uid IS NULL AND
              source_method IS NULL AND
              source_idempotency_key IS NULL AND
              source_request_sha256 IS NULL AND
              source_request IS NULL AND
              expiry_schedule_sha256 IS NOT NULL
            )
          ),
          CHECK(
            source_kind != 3 OR (
              source_session_uid IS NULL AND
              source_principal_uid IS NULL AND
              source_participant_uid IS NULL AND
              source_client_uid IS NULL AND
              source_method IS NULL AND
              source_idempotency_key IS NULL AND
              source_request_sha256 IS NULL AND
              source_request IS NULL AND
              expiry_schedule_sha256 IS NULL
            )
          ),
          CHECK(
            source_kind != 4 OR (
              source_session_uid IS NULL AND
              source_principal_uid IS NULL AND
              source_participant_uid IS NULL AND
              source_client_uid IS NULL AND
              source_method IS NULL AND
              source_idempotency_key IS NULL AND
              source_request_sha256 IS NULL AND
              source_request IS NULL AND
              expiry_schedule_sha256 IS NULL
            )
          )
        ) STRICT, WITHOUT ROWID;
        CREATE UNIQUE INDEX IF NOT EXISTS
          agent_turn_ask_public_answer_source
        ON agent_turn_ask_resolution_sources(
          source_principal_uid, source_method, source_idempotency_key
        ) WHERE source_kind = 1;
        CREATE TRIGGER IF NOT EXISTS
          agent_turn_ask_resolution_sources_update
        BEFORE UPDATE ON agent_turn_ask_resolution_sources BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask resolution sources are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS
          agent_turn_ask_resolution_sources_delete
        BEFORE DELETE ON agent_turn_ask_resolution_sources BEGIN
          SELECT RAISE(ABORT, 'Agent-Turn Ask resolution sources are append-only');
        END;
      `);
      const legacy = database.query(
        `SELECT prepared.ask_uid, prepared.execution_lease_uid,
                prepared.worker_generation, prepared.candidate_sha256,
                prepared.prepared_at, binding.runtime_binding_sha256
         FROM agent_turn_ask_prepared_resolutions AS prepared
         JOIN agent_turn_ask_bindings AS binding
           ON binding.ask_uid = prepared.ask_uid
         WHERE NOT EXISTS (
           SELECT 1 FROM agent_turn_ask_resolution_sources AS source
           WHERE source.ask_uid = prepared.ask_uid
         )
         ORDER BY prepared.ask_uid`,
      ).all() as Array<{
        ask_uid: string;
        execution_lease_uid: string;
        worker_generation: SQLiteBlob;
        candidate_sha256: SQLiteBlob;
        prepared_at: SQLiteBlob;
        runtime_binding_sha256: SQLiteBlob;
      }>;
      for (const row of legacy) {
        const sourceAt = decodeStoredCanonical(
          TimestampSchema,
          row.prepared_at,
          "legacy Agent-Turn Ask preparation time is invalid",
        );
        const sourceSha256 = agentTurnAskResolutionSourceSha256({
          askUid: row.ask_uid,
          executionLeaseUid: row.execution_lease_uid,
          workerGeneration: decodeSequence(row.worker_generation),
          runtimeBindingSha256:
            new Uint8Array(row.runtime_binding_sha256),
          sourceKind: AGENT_TURN_ASK_SOURCE_LEGACY,
          candidateSha256: new Uint8Array(row.candidate_sha256),
          sourceAt,
        });
        database.query(
          `INSERT INTO agent_turn_ask_resolution_sources(
             ask_uid, execution_lease_uid, worker_generation,
             runtime_binding_sha256, source_kind, source_session_uid,
             source_principal_uid, source_participant_uid,
             source_client_uid, source_method, source_idempotency_key,
             source_request_sha256, source_request,
             expiry_schedule_sha256, candidate_sha256, source_at,
             source_sha256
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL,
                     NULL, NULL, NULL, ?, ?, ?)`,
        ).run(
          row.ask_uid,
          row.execution_lease_uid,
          row.worker_generation,
          row.runtime_binding_sha256,
          AGENT_TURN_ASK_SOURCE_LEGACY,
          row.candidate_sha256,
          row.prepared_at,
          sourceSha256,
        );
      }
      database.exec("PRAGMA user_version = 65");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v65 Agent-Turn Ask source journal violates foreign keys",
        );
      }
    });
    migrateV65.immediate();
    version = 65;
  }
  if (version < 66) {
    const migrateV66 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_session_attention_states (
          agent_session_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES agent_sessions(agent_session_uid),
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 9),
          state_changed_at BLOB NOT NULL CHECK(length(state_changed_at) > 0)
        ) STRICT, WITHOUT ROWID;
      `);
      const sessions = database.query(
        `SELECT agent_session_uid, message
         FROM agent_sessions
         WHERE NOT EXISTS (
           SELECT 1 FROM agent_session_attention_states AS attention
           WHERE attention.agent_session_uid =
             agent_sessions.agent_session_uid
         )
         ORDER BY agent_session_uid`,
      ).all() as Array<{
        agent_session_uid: string;
        message: SQLiteBlob;
      }>;
      for (const row of sessions) {
        const session = decodeStoredCanonical(
          AgentSessionSchema,
          row.message,
          "legacy AgentSession is invalid during Attention migration",
        );
        const stateChangedAt = requireMessage(
          session.updatedAt,
          "legacy AgentSession.updated_at",
        );
        database.query(
          `INSERT INTO agent_session_attention_states(
             agent_session_uid, state, state_changed_at
           ) VALUES (?, ?, ?)`,
        ).run(
          session.agentSessionUid,
          session.state,
          canonicalProtoBytes(TimestampSchema, stateChangedAt),
        );
      }
      database.exec("PRAGMA user_version = 66");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v66 AgentSession Attention state violates foreign keys",
        );
      }
    });
    migrateV66.immediate();
    version = 66;
  }
  if (version < 67) {
    const migrateV67 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS wire_ask_owners (
          ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          owner_principal_uid TEXT NOT NULL,
          owner_participant_uid TEXT NOT NULL,
          accepted_session_uid TEXT NOT NULL,
          accepted_client_uid TEXT,
          raise_idempotency_key TEXT NOT NULL,
          raise_request_sha256 BLOB NOT NULL
            CHECK(length(raise_request_sha256) = 32),
          raised_space_seq BLOB NOT NULL
            CHECK(length(raised_space_seq) = 8),
          accepted_at BLOB NOT NULL CHECK(length(accepted_at) > 0),
          UNIQUE(owner_principal_uid, raise_idempotency_key),
          FOREIGN KEY(space_uid, owner_participant_uid)
            REFERENCES space_participants(space_uid, participant_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS wire_ask_owners_update
        BEFORE UPDATE ON wire_ask_owners BEGIN
          SELECT RAISE(ABORT, 'wire Ask owner is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS wire_ask_owners_delete
        BEFORE DELETE ON wire_ask_owners BEGIN
          SELECT RAISE(ABORT, 'wire Ask owner is append-only');
        END;
        PRAGMA user_version = 67;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v67 wire Ask ownership violates foreign keys",
        );
      }
    });
    migrateV67.immediate();
    version = 67;
  }
  if (version < 68) {
    const migrateV68 = database.transaction(() => {
      database.exec(`
        CREATE INDEX IF NOT EXISTS grants_list_order
          ON grants(created_audit_seq, grant_uid);
        PRAGMA user_version = 68;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v68 Grant list order violates foreign keys",
        );
      }
    });
    migrateV68.immediate();
    version = 68;
  }
  if (version < 69) {
    const migrateV69 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS execution_lease_authorizing_grants (
          execution_lease_uid TEXT NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          grant_uid TEXT NOT NULL,
          PRIMARY KEY(execution_lease_uid, ordinal),
          UNIQUE(execution_lease_uid, grant_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS execution_lease_authorizing_grants_lookup
          ON execution_lease_authorizing_grants(
            grant_uid, execution_lease_uid
          );
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_authorizing_grants_update
        BEFORE UPDATE ON execution_lease_authorizing_grants BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease authorizing Grant is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_authorizing_grants_delete
        BEFORE DELETE ON execution_lease_authorizing_grants BEGIN
          SELECT RAISE(ABORT, 'ExecutionLease authorizing Grant is append-only');
        END;
      `);
      const leases = database.query(
        `SELECT execution_lease_uid, message
         FROM execution_leases
         ORDER BY execution_lease_uid`,
      ).all() as Array<{
        execution_lease_uid: string;
        message: SQLiteBlob;
      }>;
      for (const row of leases) {
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          row.message,
          "stored ExecutionLease is invalid during v69 migration",
        );
        insertExecutionLeaseGrantProjectionInsideTransaction(database, lease);
      }
      database.exec("PRAGMA user_version = 69");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v69 ExecutionLease Grant projection violates foreign keys",
        );
      }
    });
    migrateV69.immediate();
    version = 69;
  }
  if (version < 70) {
    const migrateV70 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS grant_revocation_batches (
          grant_uid TEXT PRIMARY KEY NOT NULL REFERENCES grants(grant_uid),
          audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq),
          actor_principal_uid TEXT NOT NULL,
          actor_participant_uid TEXT NOT NULL,
          cutoff_at BLOB NOT NULL,
          terminal_grant_sha256 BLOB NOT NULL
            CHECK(length(terminal_grant_sha256) = 32),
          lease_count INTEGER NOT NULL CHECK(lease_count >= 0),
          lease_set_sha256 BLOB NOT NULL
            CHECK(length(lease_set_sha256) = 32),
          revocation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(revocation_sha256) = 32)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_revocation_lease_cutoffs (
          grant_uid TEXT NOT NULL
            REFERENCES grant_revocation_batches(grant_uid),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          execution_lease_uid TEXT NOT NULL UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL CHECK(prior_state IN (1, 2)),
          terminal_state INTEGER NOT NULL CHECK(terminal_state = 4),
          worker_generation BLOB,
          interruption_sha256 BLOB,
          recovery_cancellation_request_sha256 BLOB,
          recovery_cleanup_proof_sha256 BLOB,
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(grant_uid, ordinal),
          CHECK(
            interruption_sha256 IS NULL OR
            length(interruption_sha256) = 32
          ),
          CHECK(
            recovery_cancellation_request_sha256 IS NULL OR
            length(recovery_cancellation_request_sha256) = 32
          ),
          CHECK(
            recovery_cleanup_proof_sha256 IS NULL OR
            length(recovery_cleanup_proof_sha256) = 32
          )
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_generation_teardowns (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          grant_uid TEXT NOT NULL
            REFERENCES grant_revocation_batches(grant_uid),
          worker_generation BLOB NOT NULL
            CHECK(length(worker_generation) = 8),
          revocation_sha256 BLOB NOT NULL
            CHECK(length(revocation_sha256) = 32),
          request_sha256 BLOB NOT NULL
            CHECK(length(request_sha256) = 32),
          native_proof BLOB,
          observed_at BLOB,
          confirmed_at BLOB,
          receipt_sha256 BLOB,
          CHECK (
            (
              native_proof IS NULL AND observed_at IS NULL AND
              confirmed_at IS NULL AND receipt_sha256 IS NULL
            ) OR (
              native_proof IS NOT NULL AND observed_at IS NOT NULL AND
              confirmed_at IS NOT NULL AND receipt_sha256 IS NOT NULL AND
              length(receipt_sha256) = 32
            )
          )
        ) STRICT;
        CREATE INDEX IF NOT EXISTS grant_revocation_cutoff_lease
          ON grant_revocation_lease_cutoffs(execution_lease_uid);
        CREATE TRIGGER IF NOT EXISTS grant_revocation_batches_update
        BEFORE UPDATE ON grant_revocation_batches BEGIN
          SELECT RAISE(ABORT, 'Grant revocation batch is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_revocation_batches_delete
        BEFORE DELETE ON grant_revocation_batches BEGIN
          SELECT RAISE(ABORT, 'Grant revocation batch is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_revocation_lease_cutoffs_update
        BEFORE UPDATE ON grant_revocation_lease_cutoffs BEGIN
          SELECT RAISE(ABORT, 'Grant revocation lease cutoff is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_revocation_lease_cutoffs_delete
        BEFORE DELETE ON grant_revocation_lease_cutoffs BEGIN
          SELECT RAISE(ABORT, 'Grant revocation lease cutoff is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_generation_teardowns_delete
        BEFORE DELETE ON grant_generation_teardowns BEGIN
          SELECT RAISE(ABORT, 'Grant generation teardown is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_generation_teardowns_update
        BEFORE UPDATE ON grant_generation_teardowns
        WHEN
          OLD.execution_lease_uid != NEW.execution_lease_uid OR
          OLD.grant_uid != NEW.grant_uid OR
          OLD.worker_generation != NEW.worker_generation OR
          OLD.revocation_sha256 != NEW.revocation_sha256 OR
          OLD.request_sha256 != NEW.request_sha256 OR
          OLD.native_proof IS NOT NULL OR
          NEW.native_proof IS NULL OR
          NEW.observed_at IS NULL OR
          NEW.confirmed_at IS NULL OR
          NEW.receipt_sha256 IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Grant generation teardown transition is invalid');
        END;
        PRAGMA user_version = 70;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v70 Grant revocation journal violates foreign keys",
        );
      }
    });
    migrateV70.immediate();
    version = 70;
  }
  if (version < 71) {
    const migrateV71 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS grant_expiry_journal_state (
          singleton INTEGER PRIMARY KEY NOT NULL CHECK(singleton = 1),
          minimum_audit_seq BLOB NOT NULL
            CHECK(length(minimum_audit_seq) = 8)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS grant_expiry_batches (
          batch_seq BLOB PRIMARY KEY NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(batch_seq) = 8),
          last_audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(length(last_audit_seq) = 8),
          cutoff_at BLOB NOT NULL,
          grant_count INTEGER NOT NULL CHECK(grant_count > 0),
          grant_set_sha256 BLOB NOT NULL
            CHECK(length(grant_set_sha256) = 32),
          lease_count INTEGER NOT NULL CHECK(lease_count >= 0),
          lease_set_sha256 BLOB NOT NULL
            CHECK(length(lease_set_sha256) = 32),
          expiry_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(expiry_sha256) = 32)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_expiry_batch_grants (
          batch_seq BLOB NOT NULL
            REFERENCES grant_expiry_batches(batch_seq),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          grant_uid TEXT NOT NULL UNIQUE REFERENCES grants(grant_uid),
          audit_seq BLOB NOT NULL UNIQUE
            REFERENCES grant_audit_records(seq)
            CHECK(length(audit_seq) = 8),
          terminal_grant_sha256 BLOB NOT NULL
            CHECK(length(terminal_grant_sha256) = 32),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(batch_seq, ordinal),
          UNIQUE(batch_seq, ordinal, grant_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_expiry_lease_cutoffs (
          batch_seq BLOB NOT NULL
            REFERENCES grant_expiry_batches(batch_seq),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          execution_lease_uid TEXT NOT NULL UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          prior_state INTEGER NOT NULL CHECK(prior_state IN (1, 2)),
          terminal_state INTEGER NOT NULL CHECK(terminal_state = 5),
          reason_ref TEXT NOT NULL CHECK(reason_ref = 'lease_expired'),
          worker_generation BLOB
            CHECK(worker_generation IS NULL OR length(worker_generation) = 8),
          interruption_sha256 BLOB
            CHECK(interruption_sha256 IS NULL OR length(interruption_sha256) = 32),
          recovery_cancellation_request_sha256 BLOB
            CHECK(
              recovery_cancellation_request_sha256 IS NULL OR
              length(recovery_cancellation_request_sha256) = 32
            ),
          recovery_cleanup_proof_sha256 BLOB
            CHECK(
              recovery_cleanup_proof_sha256 IS NULL OR
              length(recovery_cleanup_proof_sha256) = 32
            ),
          cause_set_sha256 BLOB NOT NULL
            CHECK(length(cause_set_sha256) = 32),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          PRIMARY KEY(batch_seq, ordinal)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_expiry_lease_causes (
          batch_seq BLOB NOT NULL,
          lease_ordinal INTEGER NOT NULL CHECK(lease_ordinal >= 0),
          cause_ordinal INTEGER NOT NULL CHECK(cause_ordinal >= 0),
          grant_ordinal INTEGER NOT NULL CHECK(grant_ordinal >= 0),
          PRIMARY KEY(batch_seq, lease_ordinal, cause_ordinal),
          UNIQUE(batch_seq, lease_ordinal, grant_ordinal),
          FOREIGN KEY(batch_seq, lease_ordinal)
            REFERENCES grant_expiry_lease_cutoffs(batch_seq, ordinal),
          FOREIGN KEY(batch_seq, grant_ordinal)
            REFERENCES grant_expiry_batch_grants(batch_seq, ordinal)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_expiry_generation_teardowns (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          batch_seq BLOB NOT NULL,
          lease_ordinal INTEGER NOT NULL,
          worker_generation BLOB NOT NULL
            CHECK(length(worker_generation) = 8),
          expiry_sha256 BLOB NOT NULL CHECK(length(expiry_sha256) = 32),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          native_proof BLOB,
          observed_at BLOB,
          confirmed_at BLOB,
          receipt_sha256 BLOB,
          FOREIGN KEY(batch_seq, lease_ordinal)
            REFERENCES grant_expiry_lease_cutoffs(batch_seq, ordinal),
          CHECK (
            (
              native_proof IS NULL AND observed_at IS NULL AND
              confirmed_at IS NULL AND receipt_sha256 IS NULL
            ) OR (
              native_proof IS NOT NULL AND observed_at IS NOT NULL AND
              confirmed_at IS NOT NULL AND receipt_sha256 IS NOT NULL AND
              length(receipt_sha256) = 32
            )
          )
        ) STRICT;
        CREATE INDEX IF NOT EXISTS grant_expiry_cutoff_lease
          ON grant_expiry_lease_cutoffs(execution_lease_uid);
        CREATE TRIGGER IF NOT EXISTS grant_expiry_journal_state_update
        BEFORE UPDATE ON grant_expiry_journal_state BEGIN
          SELECT RAISE(ABORT, 'Grant expiry journal state is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_journal_state_delete
        BEFORE DELETE ON grant_expiry_journal_state BEGIN
          SELECT RAISE(ABORT, 'Grant expiry journal state is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_batches_update
        BEFORE UPDATE ON grant_expiry_batches BEGIN
          SELECT RAISE(ABORT, 'Grant expiry batch is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_batches_delete
        BEFORE DELETE ON grant_expiry_batches BEGIN
          SELECT RAISE(ABORT, 'Grant expiry batch is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_batch_grants_update
        BEFORE UPDATE ON grant_expiry_batch_grants BEGIN
          SELECT RAISE(ABORT, 'Grant expiry batch Grant is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_batch_grants_delete
        BEFORE DELETE ON grant_expiry_batch_grants BEGIN
          SELECT RAISE(ABORT, 'Grant expiry batch Grant is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_lease_cutoffs_update
        BEFORE UPDATE ON grant_expiry_lease_cutoffs BEGIN
          SELECT RAISE(ABORT, 'Grant expiry lease cutoff is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_lease_cutoffs_delete
        BEFORE DELETE ON grant_expiry_lease_cutoffs BEGIN
          SELECT RAISE(ABORT, 'Grant expiry lease cutoff is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_lease_causes_update
        BEFORE UPDATE ON grant_expiry_lease_causes BEGIN
          SELECT RAISE(ABORT, 'Grant expiry lease cause is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_lease_causes_delete
        BEFORE DELETE ON grant_expiry_lease_causes BEGIN
          SELECT RAISE(ABORT, 'Grant expiry lease cause is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_generation_teardowns_delete
        BEFORE DELETE ON grant_expiry_generation_teardowns BEGIN
          SELECT RAISE(ABORT, 'Grant expiry generation teardown is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_expiry_generation_teardowns_update
        BEFORE UPDATE ON grant_expiry_generation_teardowns
        WHEN
          OLD.execution_lease_uid != NEW.execution_lease_uid OR
          OLD.batch_seq != NEW.batch_seq OR
          OLD.lease_ordinal != NEW.lease_ordinal OR
          OLD.worker_generation != NEW.worker_generation OR
          OLD.expiry_sha256 != NEW.expiry_sha256 OR
          OLD.request_sha256 != NEW.request_sha256 OR
          OLD.native_proof IS NOT NULL OR
          NEW.native_proof IS NULL OR
          NEW.observed_at IS NULL OR
          NEW.confirmed_at IS NULL OR
          NEW.receipt_sha256 IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'Grant expiry generation teardown transition is invalid');
        END;
      `);
      const minimumAuditSeq =
        grantAuditSequenceInsideTransaction(database, ) + 1n;
      database.query(
        `INSERT OR IGNORE INTO grant_expiry_journal_state(
           singleton, minimum_audit_seq
         ) VALUES (1, ?)`,
      ).run(encodeSequence(minimumAuditSeq));
      database.exec("PRAGMA user_version = 71");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v71 Grant expiry journal violates foreign keys",
        );
      }
    });
    migrateV71.immediate();
    version = 71;
  }
  if (version < 72) {
    const migrateV72 = database.transaction(() => {
      database.exec(`
        DROP TABLE IF EXISTS grant_audit_query_principals;
        DROP TABLE IF EXISTS grant_audit_query_capabilities;
        DROP TABLE IF EXISTS grant_audit_query_records;
        CREATE TABLE IF NOT EXISTS grant_audit_query_records (
          seq BLOB PRIMARY KEY NOT NULL
            REFERENCES grant_audit_records(seq)
            CHECK(length(seq) = 8),
          kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 15),
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL
            CHECK(occurred_nanos BETWEEN 0 AND 999999999),
          source_sha256 BLOB NOT NULL CHECK(length(source_sha256) = 32)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_audit_query_principals (
          seq BLOB NOT NULL REFERENCES grant_audit_query_records(seq),
          principal_uid TEXT NOT NULL,
          PRIMARY KEY(seq, principal_uid)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS grant_audit_query_capabilities (
          seq BLOB NOT NULL REFERENCES grant_audit_query_records(seq),
          capability TEXT NOT NULL,
          PRIMARY KEY(seq, capability)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS grant_audit_query_kind
          ON grant_audit_query_records(kind, seq);
        CREATE INDEX IF NOT EXISTS grant_audit_query_occurred
          ON grant_audit_query_records(
            occurred_seconds, occurred_nanos, seq
          );
        CREATE INDEX IF NOT EXISTS grant_audit_query_principal
          ON grant_audit_query_principals(principal_uid, seq);
        CREATE INDEX IF NOT EXISTS grant_audit_query_capability
          ON grant_audit_query_capabilities(capability, seq);
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_records_update
        BEFORE UPDATE ON grant_audit_query_records BEGIN
          SELECT RAISE(ABORT, 'Grant audit query record is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_records_delete
        BEFORE DELETE ON grant_audit_query_records BEGIN
          SELECT RAISE(ABORT, 'Grant audit query record is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_principals_update
        BEFORE UPDATE ON grant_audit_query_principals BEGIN
          SELECT RAISE(ABORT, 'Grant audit query Principal is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_principals_delete
        BEFORE DELETE ON grant_audit_query_principals BEGIN
          SELECT RAISE(ABORT, 'Grant audit query Principal is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_capabilities_update
        BEFORE UPDATE ON grant_audit_query_capabilities BEGIN
          SELECT RAISE(ABORT, 'Grant audit query capability is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS grant_audit_query_capabilities_delete
        BEFORE DELETE ON grant_audit_query_capabilities BEGIN
          SELECT RAISE(ABORT, 'Grant audit query capability is append-only');
        END;
      `);
      const rows = database.query(
        `SELECT envelope, actor_principal_uid
         FROM grant_audit_records ORDER BY seq`,
      ).all() as Array<{
        envelope: SQLiteBlob;
        actor_principal_uid: string | null;
      }>;
      for (const row of rows) {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Grant audit envelope is invalid during v72 migration",
        );
        const projection =
          grantAuditQueryProjectionInsideTransaction(database, 
            envelope,
            row.actor_principal_uid ?? undefined,
          );
        requireGrantAuditQueryRecordFrameCapacity(grantAuditEventMaxFrameBytes, 
          projection.record,
        );
        insertGrantAuditQueryProjectionInsideTransaction(database, 
          projection,
        );
      }
      database.exec("PRAGMA user_version = 72");
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v72 Grant audit query projection violates foreign keys",
        );
      }
    });
    migrateV72.immediate();
    version = 72;
  }
  if (version < 73) {
    const migrateV73 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS ask_temporal_memberships_update;
        DROP TRIGGER IF EXISTS ask_temporal_memberships_delete;
        DROP TABLE IF EXISTS ask_temporal_memberships;
        DROP TABLE IF EXISTS ask_versions;
        CREATE TABLE ask_versions (
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          ask_uid TEXT NOT NULL REFERENCES asks(ask_uid),
          raised_seq BLOB NOT NULL CHECK(length(raised_seq) = 8),
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 4),
          valid_from_seq BLOB NOT NULL CHECK(length(valid_from_seq) = 8),
          message BLOB NOT NULL,
          PRIMARY KEY(space_uid, ask_uid, valid_from_seq)
        ) STRICT, WITHOUT ROWID;
        CREATE UNIQUE INDEX ask_versions_query
          ON ask_versions(space_uid, state, raised_seq, ask_uid);
        CREATE UNIQUE INDEX ask_versions_terminal
          ON ask_versions(ask_uid) WHERE state != 1;
      `);
      const rows = database.query(
        `SELECT space_uid, seq, envelope
         FROM space_ledger ORDER BY space_uid, seq`,
      ).all() as Array<{
        space_uid: string;
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
      }>;
      for (const row of rows) {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Space envelope is invalid during v73 migration",
        );
        if (
          envelope.event.case !== "ledger" ||
          (
            envelope.event.value.event.case !== "askRaised" &&
            envelope.event.value.event.case !== "askResolved"
          )
        ) {
          continue;
        }
        if (
          envelope.stream?.scopeUid !== row.space_uid ||
          envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
          envelope.seq !== decodeSequence(row.seq)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Space envelope identity is invalid during v73 migration",
          );
        }
        projectAskQueryVersionInsideTransaction(database, 
          row.space_uid,
          envelope.event.value,
          envelope.seq,
        );
      }
      database.exec(`
        CREATE TRIGGER ask_versions_update
        BEFORE UPDATE ON ask_versions BEGIN
          SELECT RAISE(ABORT, 'Ask query version is immutable');
        END;
        CREATE TRIGGER ask_versions_delete
        BEFORE DELETE ON ask_versions BEGIN
          SELECT RAISE(ABORT, 'Ask query version is append-only');
        END;
        PRAGMA user_version = 73;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v73 Ask query projection violates foreign keys",
        );
      }
    });
    migrateV73.immediate();
    version = 73;
  }
  if (version < 74) {
    const migrateV74 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS pending_ask_inventory_history_update;
        DROP TRIGGER IF EXISTS pending_ask_inventory_history_delete;
        DROP TRIGGER IF EXISTS pending_ask_host_inventory_history_update;
        DROP TRIGGER IF EXISTS pending_ask_host_inventory_history_delete;
        DROP TABLE IF EXISTS pending_ask_host_inventory_history;
        DROP TABLE IF EXISTS pending_ask_inventory_history;
        CREATE TABLE pending_ask_inventory_history (
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          source_seq BLOB NOT NULL CHECK(length(source_seq) = 8),
          pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
          inventory_sha256 BLOB NOT NULL CHECK(length(inventory_sha256) = 32),
          PRIMARY KEY(space_uid, source_seq),
          FOREIGN KEY(space_uid, source_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE pending_ask_host_inventory_history (
          revision INTEGER PRIMARY KEY AUTOINCREMENT,
          source_space_uid TEXT NOT NULL,
          source_seq BLOB NOT NULL CHECK(length(source_seq) = 8),
          pending_count INTEGER NOT NULL CHECK(pending_count >= 0),
          inventory_sha256 BLOB NOT NULL CHECK(length(inventory_sha256) = 32),
          UNIQUE(source_space_uid, source_seq),
          FOREIGN KEY(source_space_uid, source_seq)
            REFERENCES space_ledger(space_uid, seq)
        ) STRICT;
      `);
      const pendingBySpace = new Map<string, Set<string>>();
      const hostPending = new Set<string>();
      const rows = database.query(
        `SELECT space_uid, seq, envelope
         FROM space_ledger
         ORDER BY space_uid, seq`,
      ).all() as Array<{
        space_uid: string;
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
      }>;
      for (const row of rows) {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Space envelope is invalid during v74 migration",
        );
        const event = envelope.event.case === "ledger"
          ? envelope.event.value.event
          : undefined;
        if (event?.case !== "askRaised" && event?.case !== "askResolved") {
          continue;
        }
        const sequence = decodeSequence(row.seq);
        if (
          envelope.stream?.scopeUid !== row.space_uid ||
          envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
          envelope.seq !== sequence
        ) {
          throw new DurableLedgerInvariantError(
            "stored Ask inventory source is invalid during v74 migration",
          );
        }
        let pending = pendingBySpace.get(row.space_uid);
        if (pending === undefined) {
          pending = new Set();
          pendingBySpace.set(row.space_uid, pending);
        }
        if (event.case === "askRaised") {
          const ask = requireMessage(event.value.ask, "AskRaisedEvent.ask");
          if (pending.has(ask.askUid)) {
            throw new DurableLedgerInvariantError(
              "Ask inventory migration found a duplicate pending raise",
            );
          }
          pending.add(ask.askUid);
          if (hostPending.has(ask.askUid)) {
            throw new DurableLedgerInvariantError(
              "Ask inventory migration found a duplicate Host-wide raise",
            );
          }
          hostPending.add(ask.askUid);
        } else if (!pending.delete(event.value.askUid)) {
          throw new DurableLedgerInvariantError(
            "Ask inventory migration found a resolution without a pending Ask",
          );
        } else if (!hostPending.delete(event.value.askUid)) {
          throw new DurableLedgerInvariantError(
            "Ask inventory migration found a Host resolution without a pending Ask",
          );
        }
        const witness = pendingAskInventoryWitness(
          [...pending].sort(compareUtf8),
        );
        database.query(
          `INSERT INTO pending_ask_inventory_history(
             space_uid, source_seq, pending_count, inventory_sha256
           ) VALUES (?, ?, ?, ?)`,
        ).run(
          row.space_uid,
          row.seq,
          witness.count,
          witness.sha256,
        );
        const hostWitness = pendingAskInventoryWitness(
          [...hostPending].sort(compareUtf8),
        );
        database.query(
          `INSERT INTO pending_ask_host_inventory_history(
             source_space_uid, source_seq, pending_count, inventory_sha256
           ) VALUES (?, ?, ?, ?)`,
        ).run(
          row.space_uid,
          row.seq,
          hostWitness.count,
          hostWitness.sha256,
        );
      }
      database.exec(`
        CREATE TRIGGER pending_ask_inventory_history_update
        BEFORE UPDATE ON pending_ask_inventory_history BEGIN
          SELECT RAISE(ABORT, 'Pending Ask inventory history is immutable');
        END;
        CREATE TRIGGER pending_ask_inventory_history_delete
        BEFORE DELETE ON pending_ask_inventory_history BEGIN
          SELECT RAISE(ABORT, 'Pending Ask inventory history is append-only');
        END;
        CREATE TRIGGER pending_ask_host_inventory_history_update
        BEFORE UPDATE ON pending_ask_host_inventory_history BEGIN
          SELECT RAISE(ABORT, 'Pending Host Ask inventory history is immutable');
        END;
        CREATE TRIGGER pending_ask_host_inventory_history_delete
        BEFORE DELETE ON pending_ask_host_inventory_history BEGIN
          SELECT RAISE(ABORT, 'Pending Host Ask inventory history is append-only');
        END;
        PRAGMA user_version = 74;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v74 pending Ask inventory history violates foreign keys",
        );
      }
    });
    migrateV74.immediate();
    version = 74;
  }
  if (version < 75) {
    const migrateV75 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS ask_temporal_memberships_update;
        DROP TRIGGER IF EXISTS ask_temporal_memberships_delete;
        DROP TABLE IF EXISTS ask_temporal_memberships;
        CREATE TABLE ask_temporal_memberships (
          space_uid TEXT NOT NULL,
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 4),
          node_level INTEGER NOT NULL CHECK(node_level BETWEEN 0 AND 64),
          node_start BLOB NOT NULL CHECK(length(node_start) = 8),
          raised_seq BLOB NOT NULL CHECK(length(raised_seq) = 8),
          ask_uid TEXT NOT NULL,
          version_valid_from_seq BLOB NOT NULL
            CHECK(length(version_valid_from_seq) = 8),
          PRIMARY KEY(
            space_uid, state, node_level, node_start, raised_seq, ask_uid
          ),
          FOREIGN KEY(space_uid, ask_uid, version_valid_from_seq)
            REFERENCES ask_versions(space_uid, ask_uid, valid_from_seq)
        ) STRICT, WITHOUT ROWID;
      `);
      const rows = database.query(
        `SELECT space_uid, seq, envelope
         FROM space_ledger
         ORDER BY space_uid, seq`,
      ).all() as Array<{
        space_uid: string;
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
      }>;
      for (const row of rows) {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Space envelope is invalid during v75 migration",
        );
        const event = envelope.event.case === "ledger"
          ? envelope.event.value
          : undefined;
        if (event?.event.case !== "askResolved") continue;
        const sequence = decodeSequence(row.seq);
        if (
          envelope.stream?.scopeUid !== row.space_uid ||
          envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
          envelope.seq !== sequence
        ) {
          throw new DurableLedgerInvariantError(
            "stored Ask temporal source is invalid during v75 migration",
          );
        }
        projectAskTemporalMembershipsInsideTransaction(database, 
          row.space_uid,
          event,
          sequence,
        );
      }
      database.exec(`
        CREATE TRIGGER ask_temporal_memberships_update
        BEFORE UPDATE ON ask_temporal_memberships BEGIN
          SELECT RAISE(ABORT, 'Ask temporal membership is immutable');
        END;
        CREATE TRIGGER ask_temporal_memberships_delete
        BEFORE DELETE ON ask_temporal_memberships BEGIN
          SELECT RAISE(ABORT, 'Ask temporal membership is append-only');
        END;
        PRAGMA user_version = 75;
      `);
      if (
        (database.query("PRAGMA foreign_key_check").all() as unknown[])
          .length !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "schema v75 Ask temporal memberships violate foreign keys",
        );
      }
    });
    migrateV75.immediate();
    version = 75;
  }
  if (version === 75) {
    const migrateV76 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS work_schedules (
          schedule_uid TEXT PRIMARY KEY NOT NULL,
          work_item_uid TEXT NOT NULL UNIQUE
            REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 3),
          next_run_seconds INTEGER,
          next_run_nanos INTEGER CHECK(
            next_run_nanos IS NULL OR next_run_nanos BETWEEN 0 AND 999999999
          ),
          last_evaluated_seconds INTEGER,
          last_evaluated_nanos INTEGER CHECK(
            last_evaluated_nanos IS NULL OR
            last_evaluated_nanos BETWEEN 0 AND 999999999
          ),
          message BLOB NOT NULL CHECK(length(message) > 0),
          message_sha256 BLOB NOT NULL CHECK(length(message_sha256) = 32),
          CHECK(
            (next_run_seconds IS NULL) = (next_run_nanos IS NULL) AND
            (last_evaluated_seconds IS NULL) =
              (last_evaluated_nanos IS NULL)
          )
        ) STRICT;
        CREATE INDEX IF NOT EXISTS work_schedules_due
          ON work_schedules(
            state, next_run_seconds, next_run_nanos, schedule_uid
          );
        CREATE TABLE IF NOT EXISTS work_schedule_occurrence_claims (
          schedule_uid TEXT NOT NULL REFERENCES work_schedules(schedule_uid),
          scheduled_seconds INTEGER NOT NULL,
          scheduled_nanos INTEGER NOT NULL
            CHECK(scheduled_nanos BETWEEN 0 AND 999999999),
          work_attempt_uid TEXT NOT NULL UNIQUE
            REFERENCES work_attempts(work_attempt_uid),
          claimed_at BLOB NOT NULL CHECK(length(claimed_at) > 0),
          PRIMARY KEY(schedule_uid, scheduled_seconds, scheduled_nanos)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS work_schedule_occurrence_claims_update
        BEFORE UPDATE ON work_schedule_occurrence_claims BEGIN
          SELECT RAISE(ABORT, 'Work schedule occurrence claim is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS work_schedule_occurrence_claims_delete
        BEFORE DELETE ON work_schedule_occurrence_claims BEGIN
          SELECT RAISE(ABORT, 'Work schedule occurrence claims are append-only');
        END;
        PRAGMA user_version = 76;
      `);
    });
    migrateV76.immediate();
    version = 76;
  }
  if (version === 76) {
    const migrateV77 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS work_dispatch_terminal_bindings_update;
        DROP TRIGGER IF EXISTS work_dispatch_terminal_bindings_delete;
        CREATE TABLE work_dispatch_terminal_bindings_v77 (
          work_attempt_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES work_dispatch_bindings(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          dispatch_uid TEXT NOT NULL UNIQUE
            REFERENCES work_dispatch_bindings(dispatch_uid),
          outcome INTEGER NOT NULL CHECK(outcome IN (5, 6, 7, 9)),
          conversation_seq BLOB NOT NULL CHECK(length(conversation_seq) = 8),
          conversation_envelope_sha256 BLOB NOT NULL
            CHECK(length(conversation_envelope_sha256) = 32),
          attempt_board_seq BLOB NOT NULL CHECK(length(attempt_board_seq) = 8),
          item_board_seq BLOB NOT NULL CHECK(length(item_board_seq) = 8),
          cancellation_intent_sha256 BLOB
            CHECK(cancellation_intent_sha256 IS NULL OR
                  length(cancellation_intent_sha256) = 32),
          work_attempt BLOB NOT NULL CHECK(length(work_attempt) > 0),
          work_attempt_sha256 BLOB NOT NULL CHECK(length(work_attempt_sha256) = 32),
          work_item BLOB NOT NULL CHECK(length(work_item) > 0),
          work_item_sha256 BLOB NOT NULL CHECK(length(work_item_sha256) = 32),
          projected_at BLOB NOT NULL CHECK(length(projected_at) > 0),
          row_sha256 BLOB NOT NULL CHECK(length(row_sha256) = 32),
          FOREIGN KEY(space_uid, conversation_seq)
            REFERENCES space_ledger(space_uid, seq),
          FOREIGN KEY(space_uid, attempt_board_seq)
            REFERENCES board_events(space_uid, seq),
          FOREIGN KEY(space_uid, item_board_seq)
            REFERENCES board_events(space_uid, seq)
        ) STRICT;
        INSERT INTO work_dispatch_terminal_bindings_v77 SELECT *
          FROM work_dispatch_terminal_bindings;
        DROP TABLE work_dispatch_terminal_bindings;
        ALTER TABLE work_dispatch_terminal_bindings_v77
          RENAME TO work_dispatch_terminal_bindings;
        CREATE TRIGGER work_dispatch_terminal_bindings_update
        BEFORE UPDATE ON work_dispatch_terminal_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch terminal binding is immutable');
        END;
        CREATE TRIGGER work_dispatch_terminal_bindings_delete
        BEFORE DELETE ON work_dispatch_terminal_bindings BEGIN
          SELECT RAISE(ABORT, 'Work Dispatch terminal binding is append-only');
        END;
        CREATE TABLE IF NOT EXISTS work_effect_leases (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL,
          work_attempt_uid TEXT NOT NULL REFERENCES work_attempts(work_attempt_uid),
          work_item_uid TEXT NOT NULL REFERENCES work_items(work_item_uid),
          phase INTEGER NOT NULL CHECK(phase IN (1, 2)),
          verification_command_index INTEGER,
          state INTEGER NOT NULL CHECK(state BETWEEN 1 AND 5),
          lease BLOB NOT NULL CHECK(length(lease) > 0),
          invocation BLOB NOT NULL CHECK(length(invocation) > 0),
          consumed_at BLOB,
          completed_at BLOB,
          completion_request BLOB,
          completion_response BLOB,
          worker_generation BLOB UNIQUE CHECK(
            worker_generation IS NULL OR length(worker_generation) = 8
          ),
          CHECK(
            (phase = 1 AND verification_command_index IS NULL) OR
            (phase = 2 AND verification_command_index IS NOT NULL AND
             verification_command_index >= 0)
          ),
          CHECK(
            (state = 1 AND consumed_at IS NULL AND completed_at IS NULL AND
             completion_request IS NULL AND completion_response IS NULL) OR
            (state = 2 AND consumed_at IS NOT NULL AND completed_at IS NULL AND
             completion_request IS NULL AND completion_response IS NULL) OR
            (state = 3 AND consumed_at IS NOT NULL AND completed_at IS NOT NULL AND
             completion_request IS NOT NULL AND completion_response IS NOT NULL) OR
            (state IN (4, 5) AND completed_at IS NULL AND
             completion_request IS NULL AND completion_response IS NULL)
          )
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS work_effect_leases_one_live_attempt
          ON work_effect_leases(work_attempt_uid) WHERE state IN (1, 2);
        CREATE INDEX IF NOT EXISTS work_effect_leases_attempt_phase
          ON work_effect_leases(
            work_attempt_uid, phase, verification_command_index,
            execution_lease_uid
          );
        CREATE TABLE IF NOT EXISTS work_effect_worker_generation_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          next_generation BLOB NOT NULL CHECK(length(next_generation) = 8)
        ) STRICT;
        INSERT OR IGNORE INTO work_effect_worker_generation_state(
          singleton, next_generation
        ) VALUES (1, X'0000000000000001');
        PRAGMA user_version = 77;
      `);
    });
    migrateV77.immediate();
    version = 77;
  }
  if (version === 77) {
    const migrateV78 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS voice_calls (
          call_uid TEXT PRIMARY KEY NOT NULL,
          principal_uid TEXT NOT NULL,
          participant_uid TEXT NOT NULL,
          originating_client_uid TEXT NOT NULL,
          capture_idempotency_key TEXT NOT NULL
            CHECK(length(capture_idempotency_key) > 0),
          state INTEGER NOT NULL CHECK(state IN (1, 6, 7, 8)),
          message BLOB NOT NULL CHECK(length(message) > 0),
          cancel_reason_ref TEXT,
          CHECK((state = 8) = (cancel_reason_ref IS NOT NULL))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS voice_calls_capture_identity
          ON voice_calls(
            principal_uid,
            originating_client_uid,
            capture_idempotency_key
          );
        CREATE TRIGGER IF NOT EXISTS voice_calls_identity_immutable
        BEFORE UPDATE OF
          call_uid,
          principal_uid,
          participant_uid,
          originating_client_uid,
          capture_idempotency_key
        ON voice_calls BEGIN
          SELECT RAISE(ABORT, 'VoiceCall identity is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS voice_calls_delete
        BEFORE DELETE ON voice_calls BEGIN
          SELECT RAISE(ABORT, 'VoiceCall records are append-only');
        END;
        PRAGMA user_version = 78;
      `);
    });
    migrateV78.immediate();
    version = 78;
  }
  if (version === 78) {
    const migrateV79 = database.transaction(() => {
      database.exec(`
        DROP TRIGGER IF EXISTS voice_calls_identity_immutable;
        DROP TRIGGER IF EXISTS voice_calls_delete;
        DROP TABLE IF EXISTS voice_route_candidates;
        DROP TABLE IF EXISTS voice_route_asks;
        DROP TABLE IF EXISTS voice_calls_v79;
        CREATE TABLE voice_calls_v79 (
          call_uid TEXT PRIMARY KEY NOT NULL,
          principal_uid TEXT NOT NULL,
          participant_uid TEXT NOT NULL,
          originating_client_uid TEXT NOT NULL,
          capture_idempotency_key TEXT NOT NULL
            CHECK(length(capture_idempotency_key) > 0),
          state INTEGER NOT NULL CHECK(state IN (1, 3, 6, 7, 8)),
          message BLOB NOT NULL CHECK(length(message) > 0),
          routing_ask_uid TEXT,
          cancel_reason_ref TEXT,
          CHECK(state != 3 OR routing_ask_uid IS NOT NULL),
          CHECK((state = 8) = (cancel_reason_ref IS NOT NULL))
        ) STRICT;
        INSERT INTO voice_calls_v79(
          call_uid, principal_uid, participant_uid,
          originating_client_uid, capture_idempotency_key,
          state, message, routing_ask_uid, cancel_reason_ref
        )
        SELECT
          call_uid, principal_uid, participant_uid,
          originating_client_uid, capture_idempotency_key,
          state, message, NULL, cancel_reason_ref
        FROM voice_calls;
        DROP TABLE voice_calls;
        ALTER TABLE voice_calls_v79 RENAME TO voice_calls;
        CREATE UNIQUE INDEX voice_calls_capture_identity
          ON voice_calls(
            principal_uid,
            originating_client_uid,
            capture_idempotency_key
          );
        CREATE TRIGGER voice_calls_identity_immutable
        BEFORE UPDATE OF
          call_uid,
          principal_uid,
          participant_uid,
          originating_client_uid,
          capture_idempotency_key
        ON voice_calls BEGIN
          SELECT RAISE(ABORT, 'VoiceCall identity is immutable');
        END;
        CREATE TRIGGER voice_calls_routing_ask_immutable
        BEFORE UPDATE OF routing_ask_uid ON voice_calls
        WHEN OLD.routing_ask_uid IS NOT NULL OR NEW.routing_ask_uid IS NULL
        BEGIN
          SELECT RAISE(ABORT, 'VoiceCall routing Ask identity is immutable');
        END;
        CREATE TRIGGER voice_calls_delete
        BEFORE DELETE ON voice_calls BEGIN
          SELECT RAISE(ABORT, 'VoiceCall records are append-only');
        END;
        CREATE TABLE voice_route_asks (
          ask_uid TEXT PRIMARY KEY NOT NULL REFERENCES asks(ask_uid),
          call_uid TEXT NOT NULL UNIQUE REFERENCES voice_calls(call_uid),
          source_commit_request BLOB NOT NULL
            CHECK(length(source_commit_request) > 0),
          source_commit_request_sha256 BLOB NOT NULL
            CHECK(length(source_commit_request_sha256) = 32),
          candidate_set_sha256 BLOB NOT NULL
            CHECK(length(candidate_set_sha256) = 32),
          raised_space_seq BLOB NOT NULL CHECK(length(raised_space_seq) = 8),
          created_at BLOB NOT NULL CHECK(length(created_at) > 0)
        ) STRICT;
        CREATE TRIGGER voice_route_asks_update
        BEFORE UPDATE ON voice_route_asks BEGIN
          SELECT RAISE(ABORT, 'Voice route Ask owner is immutable');
        END;
        CREATE TRIGGER voice_route_asks_delete
        BEFORE DELETE ON voice_route_asks BEGIN
          SELECT RAISE(ABORT, 'Voice route Ask owners are append-only');
        END;
        CREATE TABLE voice_route_candidates (
          call_uid TEXT NOT NULL REFERENCES voice_route_asks(call_uid),
          option_key TEXT NOT NULL CHECK(length(option_key) > 0),
          ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
          route BLOB NOT NULL CHECK(length(route) > 0),
          candidate_sha256 BLOB NOT NULL
            CHECK(length(candidate_sha256) = 32),
          label TEXT NOT NULL,
          reason TEXT NOT NULL,
          PRIMARY KEY(call_uid, option_key),
          UNIQUE(call_uid, ordinal)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER voice_route_candidates_update
        BEFORE UPDATE ON voice_route_candidates BEGIN
          SELECT RAISE(ABORT, 'Voice route candidates are immutable');
        END;
        CREATE TRIGGER voice_route_candidates_delete
        BEFORE DELETE ON voice_route_candidates BEGIN
          SELECT RAISE(ABORT, 'Voice route candidates are append-only');
        END;
        PRAGMA user_version = 79;
      `);
    });
    migrateV79.immediate();
    version = 79;
  }
  if (version === 79) {
    const generationColumns = new Set(
      (database.query(
        "PRAGMA table_info(execution_lease_worker_generations)",
      ).all() as Array<{ name: string }>).map(({ name }) => name),
    );
    const hasSeal = generationColumns.has("installed_codex_seal");
    const hasSealSha256 = generationColumns.has(
      "installed_codex_seal_sha256",
    );
    if (hasSeal !== hasSealSha256) {
      throw new DurableLedgerInvariantError(
        "schema v79 has a partial Worker generation Codex seal migration",
      );
    }
    const migrateV80 = database.transaction(() => {
      database.exec(`
        ${hasSeal ? "" : `
        ALTER TABLE execution_lease_worker_generations
          ADD COLUMN installed_codex_seal BLOB
            CHECK(installed_codex_seal IS NULL OR length(installed_codex_seal) = 60);
        ALTER TABLE execution_lease_worker_generations
          ADD COLUMN installed_codex_seal_sha256 BLOB
            CHECK(
              (installed_codex_seal IS NULL) =
                (installed_codex_seal_sha256 IS NULL) AND
              (installed_codex_seal_sha256 IS NULL OR
               length(installed_codex_seal_sha256) = 32)
            );
        `}
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_worker_generation_codex_seal_immutable
        BEFORE UPDATE OF installed_codex_seal, installed_codex_seal_sha256
        ON execution_lease_worker_generations BEGIN
          SELECT RAISE(ABORT, 'Worker generation Codex seal is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS
          execution_lease_worker_generation_codex_seal_delete
        BEFORE DELETE ON execution_lease_worker_generations
        WHEN OLD.installed_codex_seal IS NOT NULL BEGIN
          SELECT RAISE(ABORT, 'Worker generation Codex seal is immutable');
        END;
        PRAGMA user_version = 80;
      `);
    });
    migrateV80.immediate();
    version = 80;
  }
  if (version === 80) {
    validateExecutionLeaseWorkerGenerationSealSchema(database);
    const migrateV81 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS harness_enrollment_generation_state (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          next_generation INTEGER NOT NULL CHECK(next_generation > 0)
        ) STRICT;
        INSERT OR IGNORE INTO harness_enrollment_generation_state(singleton, next_generation)
          VALUES (1, 1);
        CREATE TABLE IF NOT EXISTS harness_enrollment_flows (
          generation INTEGER PRIMARY KEY NOT NULL CHECK(generation > 0),
          harness_ref TEXT NOT NULL CHECK(length(CAST(harness_ref AS BLOB)) > 0),
          principal_uid TEXT NOT NULL CHECK(length(CAST(principal_uid AS BLOB)) > 0),
          session_uid TEXT NOT NULL CHECK(length(CAST(session_uid AS BLOB)) > 0),
          client_uid TEXT,
          governing_grant_uid TEXT,
          method TEXT NOT NULL CHECK(length(CAST(method AS BLOB)) > 0),
          idempotency_key TEXT NOT NULL CHECK(length(CAST(idempotency_key AS BLOB)) > 0),
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB,
          authentication_ref TEXT,
          flow_phase_ref TEXT NOT NULL CHECK(flow_phase_ref IN (
            'starting', 'waiting_for_user', 'cancelling', 'verifying_account',
            'teardown_required', 'completed', 'cancelled', 'expired', 'failed'
          )),
          state INTEGER NOT NULL CHECK(state IN (1, 2, 3, 4, 5)),
          expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms > 0),
          terminal_state TEXT,
          terminal_account_present INTEGER
            CHECK(terminal_account_present IS NULL OR terminal_account_present IN (0, 1)),
          account_display_name TEXT,
          failure_reason_ref TEXT,
          reaped INTEGER NOT NULL CHECK(reaped IN (0, 1)),
          created_at_ms INTEGER NOT NULL CHECK(created_at_ms > 0),
          updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms > 0),
          CHECK(response IS NULL OR length(response) > 0),
          CHECK(authentication_ref IS NULL OR
            (length(CAST(authentication_ref AS BLOB)) BETWEEN 1 AND 128)),
          CHECK(client_uid IS NULL OR length(CAST(client_uid AS BLOB)) > 0),
          CHECK(governing_grant_uid IS NULL OR
            length(CAST(governing_grant_uid AS BLOB)) > 0),
          CHECK(terminal_state IS NULL OR length(CAST(terminal_state AS BLOB)) > 0),
          CHECK(account_display_name IS NULL OR
            length(CAST(account_display_name AS BLOB)) <= 256),
          CHECK(failure_reason_ref IS NULL OR
            length(CAST(failure_reason_ref AS BLOB)) > 0),
          CHECK(state != 1 OR response IS NULL),
          CHECK(state != 1 OR flow_phase_ref IN (
            'starting', 'waiting_for_user', 'cancelling', 'verifying_account'
          )),
          CHECK(state != 2 OR (response IS NOT NULL AND authentication_ref IS NOT NULL)),
          CHECK(state != 3 OR (terminal_state IS NOT NULL AND
            flow_phase_ref IN ('completed', 'cancelled', 'expired', 'failed') AND reaped = 1)),
          CHECK(state != 4 OR (flow_phase_ref = 'teardown_required' AND reaped = 0)),
          CHECK(state != 5 OR (terminal_state IS NOT NULL AND
            flow_phase_ref IN ('completed', 'cancelled', 'expired', 'failed') AND reaped = 1))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS harness_enrollment_active_slot
          ON harness_enrollment_flows((1)) WHERE state IN (1, 2, 4, 5);
        CREATE TABLE IF NOT EXISTS harness_enrollment_idempotency (
          principal_uid TEXT NOT NULL,
          method TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request BLOB NOT NULL CHECK(length(request) > 0),
          response BLOB NOT NULL CHECK(length(response) > 0),
          generation INTEGER NOT NULL UNIQUE
            REFERENCES harness_enrollment_flows(generation),
          expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms > 0),
          PRIMARY KEY(principal_uid, method, idempotency_key)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS harness_enrollment_cleanup_receipts (
          generation INTEGER PRIMARY KEY NOT NULL
            REFERENCES harness_enrollment_flows(generation),
          authentication_ref TEXT,
          reason_ref TEXT NOT NULL CHECK(length(CAST(reason_ref AS BLOB)) > 0),
          reaped INTEGER NOT NULL CHECK(reaped = 1),
          recorded_at_ms INTEGER NOT NULL CHECK(recorded_at_ms > 0),
          CHECK(authentication_ref IS NULL OR
            (length(CAST(authentication_ref AS BLOB)) BETWEEN 1 AND 128))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_enrollment_audit (
          audit_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          principal_uid TEXT NOT NULL CHECK(length(CAST(principal_uid AS BLOB)) > 0),
          session_uid TEXT NOT NULL CHECK(length(CAST(session_uid AS BLOB)) > 0),
          client_uid TEXT,
          method TEXT NOT NULL CHECK(length(CAST(method AS BLOB)) > 0),
          request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
          authorization_method_ref TEXT NOT NULL
            CHECK(length(CAST(authorization_method_ref AS BLOB)) > 0),
          decision_ref TEXT NOT NULL CHECK(decision_ref IN ('allow', 'deny')),
          consumed_at_ms INTEGER NOT NULL CHECK(consumed_at_ms > 0),
          CHECK(client_uid IS NULL OR length(CAST(client_uid AS BLOB)) > 0)
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_flow_binding_immutable
        BEFORE UPDATE OF generation, harness_ref, principal_uid, session_uid,
          client_uid, governing_grant_uid, method, idempotency_key, request,
          created_at_ms
        ON harness_enrollment_flows BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment flow binding is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_flow_delete
        BEFORE DELETE ON harness_enrollment_flows BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment flows are append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_idempotency_update
        BEFORE UPDATE ON harness_enrollment_idempotency BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment idempotency is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_idempotency_delete
        BEFORE DELETE ON harness_enrollment_idempotency BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment idempotency is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_cleanup_receipts_update
        BEFORE UPDATE ON harness_enrollment_cleanup_receipts BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment cleanup receipts are immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_cleanup_receipts_delete
        BEFORE DELETE ON harness_enrollment_cleanup_receipts BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment cleanup receipts are append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_audit_update
        BEFORE UPDATE ON harness_enrollment_audit BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment audit is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS harness_enrollment_audit_delete
        BEFORE DELETE ON harness_enrollment_audit BEGIN
          SELECT RAISE(ABORT, 'Harness enrollment audit is append-only');
        END;
        PRAGMA user_version = 81;
      `);
    });
    migrateV81.immediate();
    version = 81;
  }
  if (version === 81) {
    validateExecutionLeaseWorkerGenerationSealSchema(database);
    validateHarnessEnrollmentSchema(database);
  }
  if (version === 81) {
    const migrateV82 = database.transaction(() => {
      // Keep the existing accounting tables and their foreign-key SQL intact.
      // Create the replacement parent under a temporary name so SQLite never
      // rewrites child references to a compatibility table.
      database.exec(`
        PRAGMA legacy_alter_table = OFF;
        CREATE TABLE usage_attribution_revisions_v82 (
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          revision_count INTEGER NOT NULL
            CHECK(revision_count > 0 AND revision_count <= 4294967295),
          execution_lease_uid TEXT REFERENCES execution_leases(execution_lease_uid),
          intelligence_lane INTEGER NOT NULL CHECK(intelligence_lane IN (0, 1)),
          token_source INTEGER NOT NULL CHECK(token_source IN (1, 2, 3)),
          terminal INTEGER NOT NULL CHECK(terminal IN (0, 1)),
          message BLOB NOT NULL CHECK(length(message) > 0),
          occurred_at BLOB NOT NULL CHECK(length(occurred_at) > 0),
          accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
          PRIMARY KEY(turn_uid, revision_count),
          CHECK(
            (intelligence_lane = 0 AND execution_lease_uid IS NOT NULL)
            OR
            (intelligence_lane = 1 AND execution_lease_uid IS NULL)
          )
        ) STRICT;
        CREATE INDEX usage_attribution_revisions_v82_lease
          ON usage_attribution_revisions_v82(execution_lease_uid, turn_uid, revision_count);
      `);
      const revisions = database.query(
        `SELECT turn_uid, revision_count, execution_lease_uid, message,
                occurred_at, accounted_at
         FROM usage_attribution_revisions ORDER BY rowid`,
      ).all() as Array<{ turn_uid: string; revision_count: number; execution_lease_uid: string | null; message: SQLiteBlob; occurred_at: SQLiteBlob; accounted_at: SQLiteBlob }>;
      for (const row of revisions) {
        const attribution = decodeStoredCanonical(
          UsageAttributionRevisionSchema,
          row.message,
          "stored UsageAttributionRevision is invalid during v82 migration",
        );
        database.query(
          `INSERT INTO usage_attribution_revisions_v82(
             turn_uid, revision_count, execution_lease_uid, intelligence_lane,
             token_source, terminal, message, occurred_at, accounted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(row.turn_uid, row.revision_count, row.execution_lease_uid,
          row.execution_lease_uid === null ? 1 : 0, attribution.tokenSource,
          attribution.terminal ? 1 : 0, row.message, row.occurred_at, row.accounted_at);
      }
      database.exec(`
        DROP INDEX usage_attribution_revisions_lease;
        DROP TABLE usage_attribution_revisions;
        ALTER TABLE usage_attribution_revisions_v82
          RENAME TO usage_attribution_revisions;
        DROP INDEX usage_attribution_revisions_v82_lease;
        CREATE INDEX usage_attribution_revisions_lease
          ON usage_attribution_revisions(execution_lease_uid, turn_uid, revision_count);
      `);
      database.exec(`
        CREATE TABLE usage_accounting_entries_v82 (
          turn_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          accounting_seq BLOB UNIQUE NOT NULL CHECK(length(accounting_seq) = 8),
          execution_lease_uid TEXT
            REFERENCES execution_leases(execution_lease_uid),
          intelligence_lane INTEGER NOT NULL CHECK(intelligence_lane IN (0, 1)),
          space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
          thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          dispatch_uid TEXT REFERENCES dispatches(dispatch_uid),
          autonomy_session_uid TEXT,
          provider_ref TEXT,
          model_ref TEXT,
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL
            CHECK(occurred_nanos >= 0 AND occurred_nanos <= 999999999),
          terminal INTEGER NOT NULL CHECK(terminal IN (0, 1)),
          token_source INTEGER NOT NULL CHECK(token_source IN (1, 2, 3)),
          prompt_token_delta BLOB NOT NULL CHECK(length(prompt_token_delta) = 8),
          completion_token_delta BLOB NOT NULL CHECK(length(completion_token_delta) = 8),
          cached_prompt_token_delta BLOB NOT NULL CHECK(length(cached_prompt_token_delta) = 8),
          cost_currency_ref TEXT,
          cost_delta_micros BLOB,
          cost_source INTEGER,
          pricing_basis_sha256 BLOB,
          prompt_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(prompt_token_delta_negative IN (0, 1)),
          completion_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(completion_token_delta_negative IN (0, 1)),
          cached_prompt_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(cached_prompt_token_delta_negative IN (0, 1)),
          cost_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(cost_delta_negative IN (0, 1)),
          PRIMARY KEY(turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          FOREIGN KEY(execution_lease_uid, pricing_basis_sha256)
            REFERENCES execution_lease_pricing_bindings(execution_lease_uid, pricing_basis_sha256),
          CHECK(
            (intelligence_lane = 0 AND execution_lease_uid IS NOT NULL)
            OR
            (intelligence_lane = 1 AND execution_lease_uid IS NULL)
          ),
          CHECK(
            (cost_currency_ref IS NULL AND cost_delta_micros IS NULL
              AND cost_source IS NULL AND pricing_basis_sha256 IS NULL)
            OR
            (cost_currency_ref IS NOT NULL AND cost_delta_micros IS NOT NULL
              AND cost_source IS NOT NULL AND pricing_basis_sha256 IS NOT NULL
              AND length(cost_currency_ref) > 0 AND length(cost_delta_micros) = 8
              AND cost_source IN (1, 2, 3) AND length(pricing_basis_sha256) = 32)
          )
        ) STRICT;
        INSERT INTO usage_accounting_entries_v82(
          turn_uid, revision_count, accounting_seq, execution_lease_uid,
          intelligence_lane, space_uid, thread_uid, participant_uid, dispatch_uid,
          autonomy_session_uid, provider_ref, model_ref, occurred_seconds,
          occurred_nanos, terminal, token_source, prompt_token_delta,
          completion_token_delta, cached_prompt_token_delta, cost_currency_ref,
          cost_delta_micros, cost_source, pricing_basis_sha256
          , prompt_token_delta_negative, completion_token_delta_negative,
          cached_prompt_token_delta_negative, cost_delta_negative
        )
        SELECT turn_uid, revision_count, accounting_seq, execution_lease_uid,
          CASE WHEN execution_lease_uid IS NULL THEN 1 ELSE 0 END,
          space_uid, thread_uid, participant_uid, dispatch_uid, autonomy_session_uid,
          provider_ref, model_ref, occurred_seconds, occurred_nanos, terminal,
          token_source, prompt_token_delta, completion_token_delta,
          cached_prompt_token_delta, cost_currency_ref, cost_delta_micros,
          cost_source, pricing_basis_sha256, prompt_token_delta_negative,
          completion_token_delta_negative, cached_prompt_token_delta_negative,
          cost_delta_negative
        FROM usage_accounting_entries;
        DROP TABLE usage_accounting_entries;
        ALTER TABLE usage_accounting_entries_v82 RENAME TO usage_accounting_entries;
        CREATE INDEX usage_accounting_entries_order
          ON usage_accounting_entries(occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_space
          ON usage_accounting_entries(space_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_participant
          ON usage_accounting_entries(participant_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_dispatch
          ON usage_accounting_entries(dispatch_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_autonomy
          ON usage_accounting_entries(autonomy_session_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_provider_model
          ON usage_accounting_entries(provider_ref, model_ref, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX usage_accounting_entries_cost
          ON usage_accounting_entries(cost_currency_ref, occurred_seconds, occurred_nanos, turn_uid, revision_count)
          WHERE cost_currency_ref IS NOT NULL;
      `);
      database.exec(`
        CREATE TABLE IF NOT EXISTS intelligence_turn_executions (
          turn_uid TEXT PRIMARY KEY REFERENCES turns(turn_uid),
          agent_session_uid TEXT NOT NULL REFERENCES agent_sessions(agent_session_uid),
          host_generation BLOB NOT NULL CHECK(length(host_generation) = 8),
          materialized_context_sha256 BLOB NOT NULL CHECK(length(materialized_context_sha256) = 32),
          materialized_context BLOB NOT NULL,
          started_at BLOB NOT NULL,
          state INTEGER NOT NULL CHECK(state IN (1, 2, 3))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS host_boot_generations (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          next_generation BLOB NOT NULL CHECK(length(next_generation) = 8)
        ) STRICT;
        INSERT OR IGNORE INTO host_boot_generations(singleton, next_generation)
          VALUES (1, zeroblob(8));
        PRAGMA user_version = 82;
      `);
    });
    // SQLite cannot drop a referenced parent while foreign-key enforcement is on.
    // The child definitions are left untouched and validated after the rebuild.
    const foreignKeys = (database.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
    database.exec("PRAGMA foreign_keys = OFF");
    try {
      migrateV82.immediate();
    } finally {
      database.exec(`PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`);
    }
    version = 82;
  }
  if (version === 82) {
    validateExecutionLeaseWorkerGenerationSealSchema(database);
    validateHarnessEnrollmentSchema(database);
  }
  if (version === 82) {
    const migrateV83 = database.transaction(() => {
      database.exec(`
        PRAGMA legacy_alter_table = OFF;
        CREATE TABLE IF NOT EXISTS intelligence_turn_budget_bindings (
          turn_uid TEXT NOT NULL REFERENCES intelligence_turn_executions(turn_uid),
          budget_uid TEXT NOT NULL,
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          PRIMARY KEY(turn_uid, budget_uid),
          UNIQUE(turn_uid, budget_uid, budget_revision_count, window_key, reservation_sha256),
          FOREIGN KEY(budget_uid, turn_uid, budget_revision_count, window_key, reservation_sha256)
            REFERENCES budget_reservations(budget_uid, turn_uid, budget_revision_count, window_key, reservation_sha256)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS intelligence_turn_aggregate_bindings (
          turn_uid TEXT NOT NULL REFERENCES intelligence_turn_executions(turn_uid),
          limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          dispatch_uid TEXT NOT NULL,
          aggregate_reservation_sha256 BLOB NOT NULL CHECK(length(aggregate_reservation_sha256) = 32),
          allocation_sha256 BLOB NOT NULL CHECK(length(allocation_sha256) = 32),
          binding_sha256 BLOB NOT NULL CHECK(length(binding_sha256) = 32),
          PRIMARY KEY(turn_uid, limit_kind),
          UNIQUE(turn_uid, limit_kind, dispatch_uid, aggregate_reservation_sha256, allocation_sha256, binding_sha256),
          FOREIGN KEY(dispatch_uid, turn_uid, limit_kind, aggregate_reservation_sha256, allocation_sha256)
            REFERENCES dispatch_target_aggregate_allocations(dispatch_uid, turn_uid, limit_kind, aggregate_reservation_sha256, allocation_sha256)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE budget_charge_entries_v83 (
          budget_uid TEXT NOT NULL, turn_uid TEXT NOT NULL, revision_count INTEGER NOT NULL,
          execution_lease_uid TEXT, intelligence_turn_uid TEXT,
          budget_revision_count INTEGER NOT NULL, window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          occurred_seconds INTEGER NOT NULL,
          occurred_nanos INTEGER NOT NULL CHECK(occurred_nanos BETWEEN 0 AND 999999999),
          token_delta BLOB NOT NULL CHECK(length(token_delta) = 8), cost_currency_ref TEXT,
          cost_delta_micros BLOB, change_seq BLOB CHECK(change_seq IS NULL OR length(change_seq) = 8),
          token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(token_delta_negative IN (0, 1)),
          cost_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(cost_delta_negative IN (0, 1)),
          intelligence_lane INTEGER NOT NULL DEFAULT 0 CHECK(intelligence_lane IN (0, 1)),
          PRIMARY KEY(budget_uid, turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count) REFERENCES usage_accounting_entries(turn_uid, revision_count),
          FOREIGN KEY(execution_lease_uid, budget_uid, turn_uid, budget_revision_count, window_key, reservation_sha256)
            REFERENCES execution_lease_budget_bindings(execution_lease_uid, budget_uid, turn_uid, budget_revision_count, window_key, reservation_sha256),
          FOREIGN KEY(intelligence_turn_uid, budget_uid)
            REFERENCES intelligence_turn_budget_bindings(turn_uid, budget_uid),
          CHECK((intelligence_lane = 0 AND execution_lease_uid IS NOT NULL AND intelligence_turn_uid IS NULL)
            OR (intelligence_lane = 1 AND execution_lease_uid IS NULL AND intelligence_turn_uid IS NOT NULL)),
          CHECK((cost_currency_ref IS NULL AND cost_delta_micros IS NULL)
            OR (length(cost_currency_ref) = 3 AND length(cost_delta_micros) = 8))
        ) STRICT, WITHOUT ROWID;
        INSERT INTO budget_charge_entries_v83(
          budget_uid, turn_uid, revision_count, execution_lease_uid, intelligence_turn_uid,
          budget_revision_count, window_key, reservation_sha256, occurred_seconds, occurred_nanos,
          token_delta, cost_currency_ref, cost_delta_micros, change_seq,
          token_delta_negative, cost_delta_negative, intelligence_lane)
        SELECT budget_uid, turn_uid, revision_count, execution_lease_uid, NULL,
          budget_revision_count, window_key, reservation_sha256, occurred_seconds, occurred_nanos,
          token_delta, cost_currency_ref, cost_delta_micros, change_seq,
          token_delta_negative, cost_delta_negative, 0 FROM budget_charge_entries;
        DROP TABLE budget_charge_entries;
        ALTER TABLE budget_charge_entries_v83 RENAME TO budget_charge_entries;
        CREATE INDEX budget_charge_entries_window
          ON budget_charge_entries(budget_uid, occurred_seconds, occurred_nanos, turn_uid, revision_count);
        CREATE INDEX budget_charge_entries_snapshot
          ON budget_charge_entries(budget_uid, window_key, change_seq, turn_uid, revision_count);

        CREATE TABLE dispatch_aggregate_charge_entries_v83 (
          dispatch_uid TEXT NOT NULL, limit_kind INTEGER NOT NULL CHECK(limit_kind IN (1, 2)),
          turn_uid TEXT NOT NULL, revision_count INTEGER NOT NULL, execution_lease_uid TEXT,
          intelligence_turn_uid TEXT, aggregate_reservation_sha256 BLOB NOT NULL CHECK(length(aggregate_reservation_sha256) = 32),
          allocation_sha256 BLOB NOT NULL CHECK(length(allocation_sha256) = 32),
          lease_binding_sha256 BLOB NOT NULL CHECK(length(lease_binding_sha256) = 32),
          amount_delta BLOB NOT NULL CHECK(length(amount_delta) = 8), charge_sha256 BLOB NOT NULL CHECK(length(charge_sha256) = 32),
          amount_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(amount_delta_negative IN (0, 1)),
          intelligence_lane INTEGER NOT NULL DEFAULT 0 CHECK(intelligence_lane IN (0, 1)),
          PRIMARY KEY(dispatch_uid, limit_kind, turn_uid, revision_count),
          FOREIGN KEY(turn_uid, revision_count) REFERENCES usage_accounting_entries(turn_uid, revision_count),
          FOREIGN KEY(execution_lease_uid, limit_kind, dispatch_uid, turn_uid, aggregate_reservation_sha256, allocation_sha256, lease_binding_sha256)
            REFERENCES execution_lease_aggregate_bindings(execution_lease_uid, limit_kind, dispatch_uid, turn_uid, aggregate_reservation_sha256, allocation_sha256, binding_sha256),
          FOREIGN KEY(intelligence_turn_uid, limit_kind)
            REFERENCES intelligence_turn_aggregate_bindings(turn_uid, limit_kind),
          CHECK((intelligence_lane = 0 AND execution_lease_uid IS NOT NULL AND intelligence_turn_uid IS NULL)
            OR (intelligence_lane = 1 AND execution_lease_uid IS NULL AND intelligence_turn_uid IS NOT NULL))
        ) STRICT, WITHOUT ROWID;
        INSERT INTO dispatch_aggregate_charge_entries_v83(
          dispatch_uid, limit_kind, turn_uid, revision_count, execution_lease_uid, intelligence_turn_uid,
          aggregate_reservation_sha256, allocation_sha256, lease_binding_sha256, amount_delta, charge_sha256,
          amount_delta_negative, intelligence_lane)
        SELECT dispatch_uid, limit_kind, turn_uid, revision_count, execution_lease_uid, NULL,
          aggregate_reservation_sha256, allocation_sha256, lease_binding_sha256, amount_delta, charge_sha256,
          amount_delta_negative, 0 FROM dispatch_aggregate_charge_entries;
        DROP TABLE dispatch_aggregate_charge_entries;
        ALTER TABLE dispatch_aggregate_charge_entries_v83 RENAME TO dispatch_aggregate_charge_entries;
        PRAGMA user_version = 83;
      `);
      database.exec(`
        CREATE TRIGGER budget_charge_snapshot_update BEFORE UPDATE ON budget_charge_entries BEGIN
          SELECT RAISE(ABORT, 'Budget charge is immutable');
        END;
        CREATE TRIGGER budget_charge_snapshot_delete BEFORE DELETE ON budget_charge_entries BEGIN
          SELECT RAISE(ABORT, 'Budget charge is append-only');
        END;
        CREATE TRIGGER budget_charge_snapshot_insert BEFORE INSERT ON budget_charge_entries
        WHEN NEW.change_seq IS NULL
          OR NEW.change_seq > (SELECT last_change_seq FROM budget_accounting_state WHERE singleton = 1)
          OR (NOT EXISTS (SELECT 1 FROM provider_usage_reconciliations
              WHERE turn_uid = NEW.turn_uid AND revision_count = NEW.revision_count)
            AND (NEW.change_seq < (SELECT created_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid AND turn_uid = NEW.turn_uid)
              OR NEW.change_seq > COALESCE((SELECT released_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid AND turn_uid = NEW.turn_uid), NEW.change_seq)))
        BEGIN SELECT RAISE(ABORT, 'missing Budget charge snapshot sequence'); END;
      `);
    });
    const foreignKeys = (database.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys;
    database.exec("PRAGMA foreign_keys = OFF");
    try { migrateV83.immediate(); } finally { database.exec(`PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`); }
    version = 83;
  }
  if (version === 83) {
    const migrateV84 = database.transaction(() => {
      database.exec(`
        PRAGMA legacy_alter_table = OFF;
        CREATE TABLE accounting_cap_sibling_suspension_sets_v84 (
          trigger_execution_lease_uid TEXT,
          trigger_intelligence_turn_uid TEXT
            REFERENCES intelligence_turn_executions(turn_uid),
          intelligence_lane INTEGER NOT NULL CHECK(intelligence_lane IN (0, 1)),
          trigger_idempotency_key TEXT NOT NULL
            CHECK(length(trigger_idempotency_key) > 0),
          trigger_response_sha256 BLOB NOT NULL
            CHECK(length(trigger_response_sha256) = 32),
          sibling_count INTEGER NOT NULL CHECK(sibling_count >= 0),
          suspension_set_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(suspension_set_sha256) = 32),
          PRIMARY KEY(
            intelligence_lane, trigger_idempotency_key,
            trigger_response_sha256
          ),
          UNIQUE(trigger_execution_lease_uid, trigger_idempotency_key),
          UNIQUE(trigger_intelligence_turn_uid, trigger_idempotency_key),
          FOREIGN KEY(trigger_execution_lease_uid, trigger_idempotency_key)
            REFERENCES execution_lease_usage_reports(
              execution_lease_uid, idempotency_key
            ),
          CHECK(
            (intelligence_lane = 0
              AND trigger_execution_lease_uid IS NOT NULL
              AND trigger_intelligence_turn_uid IS NULL)
            OR
            (intelligence_lane = 1
              AND trigger_execution_lease_uid IS NULL
              AND trigger_intelligence_turn_uid IS NOT NULL)
          )
        ) STRICT;
        INSERT INTO accounting_cap_sibling_suspension_sets_v84(
          trigger_execution_lease_uid, trigger_intelligence_turn_uid,
          intelligence_lane, trigger_idempotency_key,
          trigger_response_sha256, sibling_count, suspension_set_sha256
        )
        SELECT trigger_execution_lease_uid, NULL, 0,
          trigger_idempotency_key, trigger_response_sha256,
          sibling_count, suspension_set_sha256
        FROM accounting_cap_sibling_suspension_sets;
        DROP TABLE accounting_cap_sibling_suspension_sets;
        ALTER TABLE accounting_cap_sibling_suspension_sets_v84
          RENAME TO accounting_cap_sibling_suspension_sets;

        CREATE TABLE accounting_cap_sibling_suspensions_v84 (
          execution_lease_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES execution_leases(execution_lease_uid),
          trigger_execution_lease_uid TEXT,
          trigger_intelligence_turn_uid TEXT
            REFERENCES intelligence_turn_executions(turn_uid),
          intelligence_lane INTEGER NOT NULL CHECK(intelligence_lane IN (0, 1)),
          trigger_idempotency_key TEXT NOT NULL
            CHECK(length(trigger_idempotency_key) > 0),
          trigger_turn_uid TEXT NOT NULL,
          trigger_revision_count INTEGER NOT NULL
            CHECK(trigger_revision_count BETWEEN 1 AND 4294967295),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          prior_lease_state INTEGER NOT NULL CHECK(prior_lease_state IN (1, 2)),
          worker_generation BLOB,
          interruption_sha256 BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          suspension_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(suspension_sha256) = 32),
          FOREIGN KEY(trigger_execution_lease_uid, trigger_idempotency_key)
            REFERENCES execution_lease_usage_reports(
              execution_lease_uid, idempotency_key
            ),
          FOREIGN KEY(trigger_intelligence_turn_uid)
            REFERENCES intelligence_turn_executions(turn_uid),
          FOREIGN KEY(trigger_turn_uid, trigger_revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          CHECK(
            (intelligence_lane = 0
              AND trigger_execution_lease_uid IS NOT NULL
              AND trigger_intelligence_turn_uid IS NULL)
            OR
            (intelligence_lane = 1
              AND trigger_execution_lease_uid IS NULL
              AND trigger_intelligence_turn_uid IS NOT NULL)
          ),
          CHECK(
            (prior_lease_state = 1
              AND worker_generation IS NULL
              AND interruption_sha256 IS NULL)
            OR
            (prior_lease_state = 2
              AND length(worker_generation) = 8
              AND length(interruption_sha256) = 32)
          )
        ) STRICT;
        INSERT INTO accounting_cap_sibling_suspensions_v84(
          execution_lease_uid, trigger_execution_lease_uid,
          trigger_intelligence_turn_uid, intelligence_lane,
          trigger_idempotency_key, trigger_turn_uid,
          trigger_revision_count, dispatch_uid, prior_lease_state,
          worker_generation, interruption_sha256, requested_at,
          suspension_sha256
        )
        SELECT execution_lease_uid, trigger_execution_lease_uid, NULL, 0,
          trigger_idempotency_key, trigger_turn_uid,
          trigger_revision_count, dispatch_uid, prior_lease_state,
          worker_generation, interruption_sha256, requested_at,
          suspension_sha256
        FROM accounting_cap_sibling_suspensions;
        DROP TABLE accounting_cap_sibling_suspensions;
        ALTER TABLE accounting_cap_sibling_suspensions_v84
          RENAME TO accounting_cap_sibling_suspensions;
        CREATE INDEX accounting_cap_suspensions_trigger
          ON accounting_cap_sibling_suspensions(
            trigger_execution_lease_uid, trigger_idempotency_key,
            execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_intelligence_trigger
          ON accounting_cap_sibling_suspensions(
            trigger_intelligence_turn_uid, trigger_idempotency_key,
            execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_pending
          ON accounting_cap_sibling_suspensions(
            prior_lease_state, execution_lease_uid
          );
        CREATE TRIGGER accounting_cap_sibling_sets_update
        BEFORE UPDATE ON accounting_cap_sibling_suspension_sets
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension set is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_sets_delete
        BEFORE DELETE ON accounting_cap_sibling_suspension_sets
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension set is append-only'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_suspensions_update
        BEFORE UPDATE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_suspensions_delete
        BEFORE DELETE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is append-only'
          );
        END;
        PRAGMA user_version = 84;
      `);
    });
    const foreignKeys = (database.query("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    }).foreign_keys;
    database.exec("PRAGMA foreign_keys = OFF");
    try {
      migrateV84.immediate();
    } finally {
      database.exec(
        `PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`,
      );
    }
    version = 84;
  }
  if (version === 84) {
    const pricingColumns = new Set(
      (database.query("PRAGMA table_info(intelligence_turn_executions)").all() as Array<{
        name: string;
      }>).map(({ name }) => name),
    );
    const hasPricingCurrency = pricingColumns.has("pricing_currency_ref");
    const hasPricingBasis = pricingColumns.has("pricing_basis_sha256");
    if (hasPricingCurrency !== hasPricingBasis) {
      throw new DurableLedgerInvariantError(
        "Intelligence Turn execution pricing columns are incomplete",
      );
    }
    const migrateV85 = database.transaction(() => {
      if (!hasPricingCurrency) {
        database.exec(`
          ALTER TABLE intelligence_turn_executions
            ADD COLUMN pricing_currency_ref TEXT;
          ALTER TABLE intelligence_turn_executions
            ADD COLUMN pricing_basis_sha256 BLOB
            CHECK(
              (pricing_currency_ref IS NULL AND pricing_basis_sha256 IS NULL)
              OR
              (length(pricing_currency_ref) = 3
                AND length(pricing_basis_sha256) = 32)
            );
        `);
      }
      database.exec(`
        CREATE TABLE IF NOT EXISTS intelligence_turn_pricing_bindings (
          turn_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES intelligence_turn_executions(turn_uid),
          harness_ref TEXT NOT NULL CHECK(length(harness_ref) > 0),
          provider_ref TEXT NOT NULL CHECK(length(provider_ref) > 0),
          model_ref TEXT NOT NULL CHECK(length(model_ref) > 0),
          currency_ref TEXT NOT NULL CHECK(length(currency_ref) = 3),
          valid_from BLOB NOT NULL CHECK(length(valid_from) > 0),
          valid_before BLOB NOT NULL CHECK(length(valid_before) > 0),
          uncached_prompt_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(uncached_prompt_micros_per_million_tokens) = 8),
          cached_prompt_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(cached_prompt_micros_per_million_tokens) = 8),
          completion_micros_per_million_tokens BLOB NOT NULL
            CHECK(length(completion_micros_per_million_tokens) = 8),
          policy_ref TEXT NOT NULL CHECK(length(policy_ref) > 0),
          policy_revision_sha256 BLOB NOT NULL
            CHECK(length(policy_revision_sha256) = 32),
          pricing_basis BLOB NOT NULL CHECK(length(pricing_basis) > 0),
          pricing_basis_sha256 BLOB NOT NULL
            CHECK(length(pricing_basis_sha256) = 32),
          bound_at BLOB NOT NULL CHECK(length(bound_at) > 0),
          UNIQUE(turn_uid, pricing_basis_sha256)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS intelligence_turn_pricing_bindings_basis
          ON intelligence_turn_pricing_bindings(
            pricing_basis_sha256, turn_uid
          );
      `);
      database.exec("PRAGMA user_version = 85");
    });
    migrateV85.immediate();
    version = 85;
  }
  if (version === 85) {
    const migrateV86 = database.transaction(() => {
      database.exec(`
        PRAGMA legacy_alter_table = OFF;
        CREATE TABLE accounting_cap_sibling_suspensions_v86 (
          execution_lease_uid TEXT UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          suspended_execution_lease_uid TEXT UNIQUE
            REFERENCES execution_leases(execution_lease_uid),
          suspended_intelligence_turn_uid TEXT UNIQUE
            REFERENCES intelligence_turn_executions(turn_uid),
          suspended_intelligence_lane INTEGER NOT NULL
            CHECK(suspended_intelligence_lane IN (0, 1)),
          trigger_execution_lease_uid TEXT,
          trigger_intelligence_turn_uid TEXT
            REFERENCES intelligence_turn_executions(turn_uid),
          intelligence_lane INTEGER NOT NULL CHECK(intelligence_lane IN (0, 1)),
          trigger_idempotency_key TEXT NOT NULL
            CHECK(length(trigger_idempotency_key) > 0),
          trigger_turn_uid TEXT NOT NULL,
          trigger_revision_count INTEGER NOT NULL
            CHECK(trigger_revision_count BETWEEN 1 AND 4294967295),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          prior_lease_state INTEGER CHECK(prior_lease_state IN (1, 2)),
          worker_generation BLOB,
          interruption_sha256 BLOB,
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          suspension_sha256 BLOB PRIMARY KEY
            CHECK(length(suspension_sha256) = 32),
          FOREIGN KEY(trigger_execution_lease_uid, trigger_idempotency_key)
            REFERENCES execution_lease_usage_reports(
              execution_lease_uid, idempotency_key
            ),
          FOREIGN KEY(trigger_intelligence_turn_uid)
            REFERENCES intelligence_turn_executions(turn_uid),
          FOREIGN KEY(trigger_turn_uid, trigger_revision_count)
            REFERENCES usage_attribution_revisions(turn_uid, revision_count),
          CHECK(
            (intelligence_lane = 0
              AND trigger_execution_lease_uid IS NOT NULL
              AND trigger_intelligence_turn_uid IS NULL)
            OR
            (intelligence_lane = 1
              AND trigger_execution_lease_uid IS NULL
              AND trigger_intelligence_turn_uid IS NOT NULL)
          ),
          CHECK(
            (suspended_intelligence_lane = 0
              AND execution_lease_uid IS NOT NULL
              AND suspended_execution_lease_uid = execution_lease_uid
              AND suspended_intelligence_turn_uid IS NULL
              AND prior_lease_state IS NOT NULL)
            OR
            (suspended_intelligence_lane = 1
              AND execution_lease_uid IS NULL
              AND suspended_execution_lease_uid IS NULL
              AND suspended_intelligence_turn_uid IS NOT NULL
              AND prior_lease_state IS NULL)
          ),
          CHECK(
            (suspended_intelligence_lane = 1
              AND worker_generation IS NULL
              AND interruption_sha256 IS NULL)
            OR
            (suspended_intelligence_lane = 0
              AND prior_lease_state = 1
              AND worker_generation IS NULL
              AND interruption_sha256 IS NULL)
            OR
            (suspended_intelligence_lane = 0
              AND prior_lease_state = 2
              AND length(worker_generation) = 8
              AND length(interruption_sha256) = 32)
          )
        ) STRICT, WITHOUT ROWID;
        INSERT INTO accounting_cap_sibling_suspensions_v86(
          execution_lease_uid, suspended_execution_lease_uid,
          suspended_intelligence_turn_uid, suspended_intelligence_lane,
          trigger_execution_lease_uid, trigger_intelligence_turn_uid,
          intelligence_lane, trigger_idempotency_key, trigger_turn_uid,
          trigger_revision_count, dispatch_uid, prior_lease_state,
          worker_generation, interruption_sha256, requested_at,
          suspension_sha256
        )
        SELECT execution_lease_uid, execution_lease_uid, NULL, 0,
          trigger_execution_lease_uid, trigger_intelligence_turn_uid,
          intelligence_lane, trigger_idempotency_key, trigger_turn_uid,
          trigger_revision_count, dispatch_uid, prior_lease_state,
          worker_generation, interruption_sha256, requested_at,
          suspension_sha256
        FROM accounting_cap_sibling_suspensions;
        DROP TABLE accounting_cap_sibling_suspensions;
        ALTER TABLE accounting_cap_sibling_suspensions_v86
          RENAME TO accounting_cap_sibling_suspensions;
        CREATE INDEX accounting_cap_suspensions_trigger
          ON accounting_cap_sibling_suspensions(
            trigger_execution_lease_uid, trigger_idempotency_key,
            execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_intelligence_trigger
          ON accounting_cap_sibling_suspensions(
            trigger_intelligence_turn_uid, trigger_idempotency_key,
            execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_pending
          ON accounting_cap_sibling_suspensions(
            prior_lease_state, execution_lease_uid
          );
        CREATE INDEX accounting_cap_suspensions_intelligence_target
          ON accounting_cap_sibling_suspensions(
            suspended_intelligence_turn_uid, trigger_turn_uid
          );
        CREATE TRIGGER accounting_cap_sibling_suspensions_update
        BEFORE UPDATE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is immutable'
          );
        END;
        CREATE TRIGGER accounting_cap_sibling_suspensions_delete
        BEFORE DELETE ON accounting_cap_sibling_suspensions
        BEGIN
          SELECT RAISE(
            ABORT,
            'accounting cap sibling suspension is append-only'
          );
        END;

        CREATE TABLE IF NOT EXISTS intelligence_turn_cancellation_requests (
          turn_uid TEXT PRIMARY KEY NOT NULL
            REFERENCES intelligence_turn_executions(turn_uid),
          reason_ref TEXT NOT NULL CHECK(reason_ref IN (
            'accounting_cap_exceeded', 'budget_replanned'
          )),
          requested_at BLOB NOT NULL CHECK(length(requested_at) > 0),
          request_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(request_sha256) = 32)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS intelligence_turn_cancellation_requests_update
        BEFORE UPDATE ON intelligence_turn_cancellation_requests BEGIN
          SELECT RAISE(ABORT, 'Intelligence cancellation request is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS intelligence_turn_cancellation_requests_delete
        BEFORE DELETE ON intelligence_turn_cancellation_requests BEGIN
          SELECT RAISE(ABORT, 'Intelligence cancellation request is append-only');
        END;

        CREATE TABLE IF NOT EXISTS intelligence_turn_budget_invalidations (
          turn_uid TEXT NOT NULL,
          budget_uid TEXT NOT NULL,
          revision_count INTEGER NOT NULL,
          change_seq BLOB NOT NULL CHECK(length(change_seq) = 8),
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          reservation_sha256 BLOB NOT NULL
            CHECK(length(reservation_sha256) = 32),
          maximum_additional_token_count BLOB,
          cost_currency_ref TEXT,
          maximum_additional_cost_micros BLOB,
          reason_ref TEXT NOT NULL CHECK(reason_ref = 'budget_replanned'),
          invalidated_at BLOB NOT NULL CHECK(length(invalidated_at) > 0),
          invalidation_sha256 BLOB NOT NULL UNIQUE
            CHECK(length(invalidation_sha256) = 32),
          PRIMARY KEY(turn_uid, budget_uid, revision_count),
          FOREIGN KEY(budget_uid, revision_count, change_seq)
            REFERENCES budget_cap_replans(
              budget_uid, revision_count, change_seq
            ),
          FOREIGN KEY(
            turn_uid, budget_uid, budget_revision_count,
            window_key, reservation_sha256
          ) REFERENCES intelligence_turn_budget_bindings(
            turn_uid, budget_uid, budget_revision_count,
            window_key, reservation_sha256
          ),
          CHECK(
            maximum_additional_token_count IS NULL
            OR length(maximum_additional_token_count) = 8
          ),
          CHECK(
            (cost_currency_ref IS NULL
              AND maximum_additional_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(maximum_additional_cost_micros) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS intelligence_turn_budget_invalidations_live
          ON intelligence_turn_budget_invalidations(
            budget_uid, revision_count, turn_uid
          );
        CREATE TRIGGER IF NOT EXISTS intelligence_turn_budget_invalidations_update
        BEFORE UPDATE ON intelligence_turn_budget_invalidations BEGIN
          SELECT RAISE(ABORT, 'Intelligence Budget invalidation is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS intelligence_turn_budget_invalidations_delete
        BEFORE DELETE ON intelligence_turn_budget_invalidations BEGIN
          SELECT RAISE(ABORT, 'Intelligence Budget invalidation is append-only');
        END;
        PRAGMA user_version = 86;
      `);
    });
    const foreignKeys = (database.query("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    }).foreign_keys;
    database.exec("PRAGMA foreign_keys = OFF");
    try {
      migrateV86.immediate();
    } finally {
      database.exec(
        `PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`,
      );
    }
    version = 86;
  }
  if (version === 86) {
    const migrateV87 = database.transaction(() => {
      database.exec(`
        PRAGMA legacy_alter_table = OFF;
        CREATE TABLE budget_reservations_v87 (
          budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
          turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
          dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
          budget_revision_count INTEGER NOT NULL,
          window_key BLOB NOT NULL CHECK(length(window_key) = 32),
          admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
          total_token_count BLOB,
          remaining_token_count BLOB,
          cost_currency_ref TEXT,
          total_cost_micros BLOB,
          remaining_cost_micros BLOB,
          reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
          released_at BLOB,
          created_change_seq BLOB
            CHECK(created_change_seq IS NULL OR length(created_change_seq) = 8),
          released_change_seq BLOB
            CHECK(released_change_seq IS NULL OR length(released_change_seq) = 8),
          PRIMARY KEY(budget_uid, turn_uid, window_key),
          UNIQUE(
            budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
          ),
          FOREIGN KEY(budget_uid, budget_revision_count)
            REFERENCES budget_revisions(budget_uid, revision_count),
          FOREIGN KEY(budget_uid, window_key)
            REFERENCES budget_windows(budget_uid, window_key),
          CHECK(
            (total_token_count IS NULL AND remaining_token_count IS NULL)
            OR
            (length(total_token_count) = 8
              AND length(remaining_token_count) = 8)
          ),
          CHECK(
            (cost_currency_ref IS NULL AND total_cost_micros IS NULL
              AND remaining_cost_micros IS NULL)
            OR
            (length(cost_currency_ref) = 3
              AND length(total_cost_micros) = 8
              AND length(remaining_cost_micros) = 8)
          ),
          CHECK(total_token_count IS NOT NULL OR total_cost_micros IS NOT NULL)
        ) STRICT, WITHOUT ROWID;
        INSERT INTO budget_reservations_v87
        SELECT * FROM budget_reservations;
        DROP TRIGGER budget_charge_snapshot_insert;
        DROP TABLE budget_reservations;
        ALTER TABLE budget_reservations_v87 RENAME TO budget_reservations;
        CREATE INDEX budget_reservations_dispatch
          ON budget_reservations(dispatch_uid, turn_uid, budget_uid);
        CREATE INDEX budget_reservations_snapshot
          ON budget_reservations(
            budget_uid, window_key, created_change_seq,
            released_change_seq, turn_uid
          );
        CREATE UNIQUE INDEX budget_reservations_live
          ON budget_reservations(budget_uid, turn_uid)
          WHERE released_at IS NULL;

        CREATE TRIGGER budget_reservation_snapshot_insert
        BEFORE INSERT ON budget_reservations
        WHEN NEW.created_change_seq IS NULL
          OR NEW.released_change_seq IS NOT NULL
          OR NEW.created_change_seq > (
            SELECT last_change_seq FROM budget_accounting_state
            WHERE singleton = 1
          )
        BEGIN
          SELECT RAISE(ABORT, 'invalid Budget reservation snapshot sequence');
        END;
        CREATE TRIGGER budget_reservation_snapshot_release
        BEFORE UPDATE OF released_at, released_change_seq ON budget_reservations
        WHEN (NEW.released_at IS NULL) != (NEW.released_change_seq IS NULL)
          OR (OLD.released_change_seq IS NOT NULL AND (
            NEW.released_change_seq IS NULL
            OR NEW.released_change_seq != OLD.released_change_seq
            OR NEW.released_at != OLD.released_at
          ))
          OR (NEW.released_change_seq IS NOT NULL AND (
            NEW.released_change_seq < NEW.created_change_seq
            OR NEW.released_change_seq > (
              SELECT last_change_seq FROM budget_accounting_state
              WHERE singleton = 1
            )
          ))
        BEGIN
          SELECT RAISE(ABORT, 'incomplete Budget reservation release sequence');
        END;
        CREATE TRIGGER budget_reservation_snapshot_sequence_update
        BEFORE UPDATE OF created_change_seq ON budget_reservations
        WHEN NEW.created_change_seq IS NULL
          OR NEW.created_change_seq != OLD.created_change_seq
        BEGIN
          SELECT RAISE(ABORT, 'Budget reservation creation sequence is immutable');
        END;
        CREATE TRIGGER budget_reservation_snapshot_delete
        BEFORE DELETE ON budget_reservations
        BEGIN
          SELECT RAISE(ABORT, 'Budget reservation is append-only');
        END;

        CREATE TRIGGER budget_charge_snapshot_insert
        BEFORE INSERT ON budget_charge_entries
        WHEN NEW.change_seq IS NULL
          OR NEW.change_seq > (
            SELECT last_change_seq FROM budget_accounting_state
            WHERE singleton = 1
          )
          OR (
            NOT EXISTS (
              SELECT 1 FROM provider_usage_reconciliations
              WHERE turn_uid = NEW.turn_uid
                AND revision_count = NEW.revision_count
            )
            AND (
              NEW.change_seq < (
                SELECT created_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid
                  AND turn_uid = NEW.turn_uid
                  AND reservation_sha256 = NEW.reservation_sha256
              )
              OR NEW.change_seq > COALESCE((
                SELECT released_change_seq FROM budget_reservations
                WHERE budget_uid = NEW.budget_uid
                  AND turn_uid = NEW.turn_uid
                  AND reservation_sha256 = NEW.reservation_sha256
              ), NEW.change_seq)
            )
          )
        BEGIN
          SELECT RAISE(ABORT, 'missing Budget charge snapshot sequence');
        END;

        CREATE TABLE IF NOT EXISTS budget_admission_rollovers (
          turn_uid TEXT NOT NULL REFERENCES dispatch_target_admission_plans(turn_uid),
          rollover_count INTEGER NOT NULL CHECK(rollover_count > 0),
          plan_sha256 BLOB NOT NULL CHECK(length(plan_sha256) = 32),
          rolled_at BLOB NOT NULL CHECK(length(rolled_at) > 0),
          predecessor_set_sha256 BLOB NOT NULL CHECK(length(predecessor_set_sha256) = 32),
          successor_set_sha256 BLOB NOT NULL CHECK(length(successor_set_sha256) = 32),
          rollover_sha256 BLOB NOT NULL UNIQUE CHECK(length(rollover_sha256) = 32),
          PRIMARY KEY(turn_uid, rollover_count)
        ) STRICT, WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS budget_admission_rollovers_update
        BEFORE UPDATE ON budget_admission_rollovers BEGIN
          SELECT RAISE(ABORT, 'Budget admission rollover is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS budget_admission_rollovers_delete
        BEFORE DELETE ON budget_admission_rollovers BEGIN
          SELECT RAISE(ABORT, 'Budget admission rollover is append-only');
        END;

        CREATE TABLE IF NOT EXISTS budget_reservation_rollovers (
          turn_uid TEXT NOT NULL,
          rollover_count INTEGER NOT NULL CHECK(rollover_count > 0),
          budget_uid TEXT NOT NULL,
          predecessor_budget_revision_count INTEGER NOT NULL,
          predecessor_window_key BLOB NOT NULL CHECK(length(predecessor_window_key) = 32),
          predecessor_reservation_sha256 BLOB NOT NULL CHECK(length(predecessor_reservation_sha256) = 32),
          successor_budget_revision_count INTEGER,
          successor_window_key BLOB,
          successor_reservation_sha256 BLOB,
          released_change_seq BLOB NOT NULL CHECK(length(released_change_seq) = 8),
          created_change_seq BLOB CHECK(created_change_seq IS NULL OR length(created_change_seq) = 8),
          PRIMARY KEY(turn_uid, rollover_count, budget_uid),
          FOREIGN KEY(turn_uid, rollover_count)
            REFERENCES budget_admission_rollovers(turn_uid, rollover_count),
          FOREIGN KEY(
            budget_uid, turn_uid, predecessor_budget_revision_count,
            predecessor_window_key, predecessor_reservation_sha256
          ) REFERENCES budget_reservations(
            budget_uid, turn_uid, budget_revision_count,
            window_key, reservation_sha256
          ),
          FOREIGN KEY(
            budget_uid, turn_uid, successor_budget_revision_count,
            successor_window_key, successor_reservation_sha256
          ) REFERENCES budget_reservations(
            budget_uid, turn_uid, budget_revision_count,
            window_key, reservation_sha256
          ),
          CHECK(
            (successor_budget_revision_count IS NULL
              AND successor_window_key IS NULL
              AND successor_reservation_sha256 IS NULL
              AND created_change_seq IS NULL)
            OR
            (successor_budget_revision_count IS NOT NULL
              AND length(successor_window_key) = 32
              AND length(successor_reservation_sha256) = 32
              AND length(created_change_seq) = 8)
          )
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS budget_reservation_rollovers_budget
          ON budget_reservation_rollovers(budget_uid, turn_uid, rollover_count);
        CREATE TRIGGER IF NOT EXISTS budget_reservation_rollovers_update
        BEFORE UPDATE ON budget_reservation_rollovers BEGIN
          SELECT RAISE(ABORT, 'Budget reservation rollover is immutable');
        END;
        CREATE TRIGGER IF NOT EXISTS budget_reservation_rollovers_delete
        BEFORE DELETE ON budget_reservation_rollovers BEGIN
          SELECT RAISE(ABORT, 'Budget reservation rollover is append-only');
        END;
        PRAGMA user_version = 87;
      `);
    });
    const foreignKeys = (database.query("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    }).foreign_keys;
    database.exec("PRAGMA foreign_keys = OFF");
    try {
      migrateV87.immediate();
    } finally {
      database.exec(
        `PRAGMA foreign_keys = ${foreignKeys === 1 ? "ON" : "OFF"}`,
      );
    }
    version = 87;
  }
  if (version === 87) {
    validateExecutionLeaseWorkerGenerationSealSchema(database);
    validateHarnessEnrollmentSchema(database);
  }
  if (version !== SCHEMA_VERSION) {
    throw new DurableLedgerInvariantError(
      `database schema migration stopped at ${version}`,
    );
  }
}
