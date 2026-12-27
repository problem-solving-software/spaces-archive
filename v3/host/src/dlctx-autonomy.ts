
import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Dispatch,
  Grant,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AnswerCommitMode,
  AskKind,
  AskSchema,
  AskState,
  AutonomyApprovalVariantSchema,
  AutonomyActivityKind,
  type AutonomySession,
  AutonomySessionSchema,
  AutonomyState,
  GrantScopeSchema,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ReportAgentTurnProgressRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  requireVerifiedWorkerGenerationTeardown,
  type VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";
import {
  canonicalRecoverySuccessorCancellationRequest,
  type RecoverySuccessorCancellationRequestFields,
} from "./recovery-successor-cleanup-proof.ts";
import {
  AutonomyLeaseAuthorityError,
  validateAutonomyLeaseAuthority,
  type VerifiedAutonomyLeaseAuthority,
} from "./autonomy-lease-authority.ts";
import {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";

import {
  autonomyAnswerDeliverySha256,
  autonomyApprovalDecisionSha256,
  autonomySessionEffectiveDeadline,
  bytesEqual,
  canonicalSql,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  grantScopeKindCode,
  isAutonomyGenerationTeardownReceipt,
  nullableBytesEqual,
  requireMessage,
  requireUID,
  sameGrantBeforeRevocation,
  sameGrantCreationLineage,
  sameTimestampColumns,
  sha256,
  timestamp,
  turnUsageHasNonzeroValue,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  requireDurableAutonomyAuthoritySourceInsideTransaction,
} from "./durable-space-ledger-validators.ts";

import {
  requireLiveGrantTerminalFrameCapacity,
  requireAutonomySessionReadFrameCapacity,
  validateGrantAuditQueryProjectionInsideTransaction,
} from "./durable-ledger-ops.ts";
import {
  ledgerAutonomySessionAt,
  ledgerFindAutonomyGenerationTeardown,
  ledgerFindAutonomySessionAuthorizationScope,
  ledgerListAutonomySessionPage,
  ledgerListPendingAutonomyGenerationTeardowns,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionPage,
  AutonomySessionPageQuery,
  AutonomySessionSnapshot,
} from "./durable-space-ledger.ts";

import {
  lgcFindRecoverySuccessorCleanupProof,
  lgcFindRecoverySuccessorPendingGenerationTeardown,
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcListPendingAutonomyGenerationTeardowns(
  ctx: lgcCtx,

): readonly AutonomyGenerationTeardownRequest[] {
    return ledgerListPendingAutonomyGenerationTeardowns(ctx.database);
  }

export function lgcFindAutonomyGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
): AutonomyGenerationTeardownRequest | AutonomyGenerationTeardownReceipt | undefined {
    return ledgerFindAutonomyGenerationTeardown(ctx.database, executionLeaseUid);
  }

export function lgcConfirmAutonomyGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): AutonomyGenerationTeardownReceipt {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const trusted = requireVerifiedWorkerGenerationTeardown(teardown);
    const confirmedAt = timestamp(at);
    const transaction = ctx.database.transaction(() => {
      const current = lgcFindAutonomyGenerationTeardown(ctx, executionLeaseUid);
      if (current === undefined) {
        throw new DurableLedgerInvariantError(
          "autonomy generation teardown request is missing");
      }
      if (
        trusted.workerGeneration !== current.workerGeneration ||
        !bytesEqual(
          trusted.teardownRequestSha256,
          current.requestSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "autonomy generation teardown proof conflicts");
      }
      if ("receiptSha256" in current) return current;
      const receiptSha256 = framedSha256(
        "spaces.v1/autonomy-generation-teardown-receipt/1",
        [
          Buffer.from(current.autonomySessionUid, "utf8"),
          Buffer.from(executionLeaseUid, "utf8"),
          encodeSequence(current.workerGeneration),
          Buffer.from([current.terminalState]),
          current.endingSha256,
          current.requestSha256,
          trusted.nativeProof,
          canonicalProtoBytes(TimestampSchema, confirmedAt),
          canonicalProtoBytes(TimestampSchema, confirmedAt),
        ]);
      const changed = ctx.database.query(
        `UPDATE autonomy_generation_teardowns
         SET native_proof = ?, observed_at = ?, confirmed_at = ?,
             receipt_sha256 = ?
         WHERE execution_lease_uid = ? AND receipt_sha256 IS NULL`).run(
        trusted.nativeProof,
        canonicalProtoBytes(TimestampSchema, confirmedAt),
        canonicalProtoBytes(TimestampSchema, confirmedAt),
        receiptSha256,
        executionLeaseUid);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "autonomy generation teardown confirmation CAS lost");
      }
      return {
        ...current,
        nativeProof: Uint8Array.from(trusted.nativeProof),
        observedAt: clone(TimestampSchema, confirmedAt),
        confirmedAt: clone(TimestampSchema, confirmedAt),
        receiptSha256,
      };
    });
    return transaction.immediate();
  }

export function lgcAutonomySessionAt(
  ctx: lgcCtx,
  autonomySessionUid: string,
  snapshotSequence?: bigint,
): AutonomySessionSnapshot {
    return ledgerAutonomySessionAt(ctx.database, autonomySessionUid, snapshotSequence);
  }

export function lgcFindAutonomySession(
  ctx: lgcCtx,
  autonomySessionUid: string,
): AutonomySession | undefined {
    return lgcAutonomySessionAt(ctx, autonomySessionUid).session;
  }

export function lgcFindAutonomySessionAuthorizationScope(
  ctx: lgcCtx,
  autonomySessionUid: string,
): | { readonly hostWide: true }
    | { readonly spaceUid: string }
    | undefined {
    return ledgerFindAutonomySessionAuthorizationScope(ctx.database, autonomySessionUid);
  }

export function lgcListAutonomySessionPage(
  ctx: lgcCtx,
  query: AutonomySessionPageQuery,
): AutonomySessionPage {
    return ledgerListAutonomySessionPage(ctx.database, query);
  }

export function lgcValidateAutonomyLeaseAuthority(
  ctx: lgcCtx,
  lease: ExecutionLease,
  agentSession: AgentSession,
  turn: Turn,
  dispatch: Dispatch,
  trustedNow: Date,
  enforceStartIdleDeadline = true,
): VerifiedAutonomyLeaseAuthority | undefined {
    try {
      const authority = validateAutonomyLeaseAuthority(
        ctx.autonomyLeaseAuthorityResolver,
        { lease, agentSession, turn, dispatch, trustedNow },
        enforceStartIdleDeadline);
      if (authority !== undefined) {
        requireDurableAutonomyAuthoritySourceInsideTransaction(ctx.database, 
          authority);
      }
      return authority;
    } catch (error) {
      if (error instanceof AutonomyLeaseAuthorityError) {
        throw new DurableLedgerInvariantError(error.message);
      }
      throw error;
    }
  }

export function lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction(
  ctx: lgcCtx,
  lease: ExecutionLease,
  agentSession: AgentSession,
  turn: Turn,
  dispatch: Dispatch,
  trustedNow: Date,
): void {
    const current = lgcValidateAutonomyLeaseAuthority(ctx, 
      lease,
      agentSession,
      turn,
      dispatch,
      trustedNow,
      false);
    if (current === undefined) return;
    const stored = ctx.database.query(
      `SELECT autonomy_session_uid, approval_ask_uid,
              evaluation_revision_sha256, session_sha256,
              envelope_sha256, grant_set_sha256
       FROM execution_lease_autonomy_authority
       WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
      autonomy_session_uid: string;
      approval_ask_uid: string;
      evaluation_revision_sha256: SQLiteBlob;
      session_sha256: SQLiteBlob;
      envelope_sha256: SQLiteBlob;
      grant_set_sha256: SQLiteBlob;
    } | null;
    if (
      stored === null ||
      stored.autonomy_session_uid !== current.autonomySessionUid ||
      stored.approval_ask_uid !== current.approvalAskUid ||
      !bytesEqual(
        stored.evaluation_revision_sha256,
        current.evaluationRevisionSha256) ||
      !bytesEqual(stored.session_sha256, current.sessionSha256) ||
      !bytesEqual(stored.envelope_sha256, current.envelopeSha256) ||
      !bytesEqual(stored.grant_set_sha256, current.grantSetSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "live autonomy authority differs from the immutable lease snapshot");
    }
  }

export function lgcValidateAutonomyApprovalProjectionInsideTransaction(
  ctx: lgcCtx,

): void {
    for (
      const [name, expected] of [
        [
          "grant_audit_query_records",
          `CREATE TABLE grant_audit_query_records (
            seq BLOB PRIMARY KEY NOT NULL
              REFERENCES grant_audit_records(seq)
              CHECK(length(seq) = 8),
            kind INTEGER NOT NULL CHECK(kind BETWEEN 1 AND 15),
            occurred_seconds INTEGER NOT NULL,
            occurred_nanos INTEGER NOT NULL
              CHECK(occurred_nanos BETWEEN 0 AND 999999999),
            source_sha256 BLOB NOT NULL CHECK(length(source_sha256) = 32)
          ) STRICT, WITHOUT ROWID`,
        ],
        [
          "grant_audit_query_principals",
          `CREATE TABLE grant_audit_query_principals (
            seq BLOB NOT NULL REFERENCES grant_audit_query_records(seq),
            principal_uid TEXT NOT NULL,
            PRIMARY KEY(seq, principal_uid)
          ) STRICT, WITHOUT ROWID`,
        ],
        [
          "grant_audit_query_capabilities",
          `CREATE TABLE grant_audit_query_capabilities (
            seq BLOB NOT NULL REFERENCES grant_audit_query_records(seq),
            capability TEXT NOT NULL,
            PRIMARY KEY(seq, capability)
          ) STRICT, WITHOUT ROWID`,
        ],
      ] as const
    ) {
      const table = ctx.database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) as { sql: string | null } | null;
      if (
        canonicalSql(table?.sql ?? null) !== canonicalSql(expected)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant audit query table is invalid");
      }
    }
    for (
      const [name, expected] of [
        [
          "grant_audit_query_kind",
          `CREATE INDEX grant_audit_query_kind
           ON grant_audit_query_records(kind, seq)`,
        ],
        [
          "grant_audit_query_occurred",
          `CREATE INDEX grant_audit_query_occurred
           ON grant_audit_query_records(
             occurred_seconds, occurred_nanos, seq
           )`,
        ],
        [
          "grant_audit_query_principal",
          `CREATE INDEX grant_audit_query_principal
           ON grant_audit_query_principals(principal_uid, seq)`,
        ],
        [
          "grant_audit_query_capability",
          `CREATE INDEX grant_audit_query_capability
           ON grant_audit_query_capabilities(capability, seq)`,
        ],
      ] as const
    ) {
      const index = ctx.database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) as { sql: string | null } | null;
      if (
        canonicalSql(index?.sql ?? null) !== canonicalSql(expected)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant audit query index is invalid");
      }
    }
    for (
      const [name, expected] of [
        [
          "grant_audit_records_update",
          `CREATE TRIGGER grant_audit_records_update
           BEFORE UPDATE ON grant_audit_records BEGIN
             SELECT RAISE(ABORT, 'Grant audit record is immutable');
           END`,
        ],
        [
          "grant_audit_records_delete",
          `CREATE TRIGGER grant_audit_records_delete
           BEFORE DELETE ON grant_audit_records BEGIN
             SELECT RAISE(ABORT, 'Grant audit stream is append-only');
           END`,
        ],
        [
          "grant_audit_query_records_update",
          `CREATE TRIGGER grant_audit_query_records_update
           BEFORE UPDATE ON grant_audit_query_records BEGIN
             SELECT RAISE(ABORT, 'Grant audit query record is immutable');
           END`,
        ],
        [
          "grant_audit_query_records_delete",
          `CREATE TRIGGER grant_audit_query_records_delete
           BEFORE DELETE ON grant_audit_query_records BEGIN
             SELECT RAISE(ABORT, 'Grant audit query record is append-only');
           END`,
        ],
        [
          "grant_audit_query_principals_update",
          `CREATE TRIGGER grant_audit_query_principals_update
           BEFORE UPDATE ON grant_audit_query_principals BEGIN
             SELECT RAISE(ABORT, 'Grant audit query Principal is immutable');
           END`,
        ],
        [
          "grant_audit_query_principals_delete",
          `CREATE TRIGGER grant_audit_query_principals_delete
           BEFORE DELETE ON grant_audit_query_principals BEGIN
             SELECT RAISE(ABORT, 'Grant audit query Principal is append-only');
           END`,
        ],
        [
          "grant_audit_query_capabilities_update",
          `CREATE TRIGGER grant_audit_query_capabilities_update
           BEFORE UPDATE ON grant_audit_query_capabilities BEGIN
             SELECT RAISE(ABORT, 'Grant audit query capability is immutable');
           END`,
        ],
        [
          "grant_audit_query_capabilities_delete",
          `CREATE TRIGGER grant_audit_query_capabilities_delete
           BEFORE DELETE ON grant_audit_query_capabilities BEGIN
             SELECT RAISE(ABORT, 'Grant audit query capability is append-only');
           END`,
        ],
      ] as const
    ) {
      const trigger = ctx.database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
      if (
        canonicalSql(trigger?.sql ?? null) !== canonicalSql(expected)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant audit query immutability trigger is invalid");
      }
    }
    const grantListOrderIndex = ctx.database.query(
      `SELECT sql FROM sqlite_schema
       WHERE type = 'index' AND name = 'grants_list_order'`).get() as { sql: string | null } | null;
    if (
      canonicalSql(grantListOrderIndex?.sql ?? null) !== canonicalSql(
        `CREATE INDEX grants_list_order
         ON grants(created_audit_seq, grant_uid)`)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant list order index is invalid");
    }
    const head = ctx.database.query(
      "SELECT host_uid, last_seq FROM grant_audit_heads WHERE singleton = 1").get() as { host_uid: string; last_seq: SQLiteBlob } | null;
    const records = ctx.database.query(
      `SELECT seq, envelope, actor_principal_uid, envelope_sha256
       FROM grant_audit_records ORDER BY seq`).all() as Array<{
      seq: SQLiteBlob;
      envelope: SQLiteBlob;
      actor_principal_uid: string | null;
      envelope_sha256: SQLiteBlob;
    }>;
    if ((head === null) !== (records.length === 0)) {
      throw new DurableLedgerInvariantError(
        "Grant audit head and records differ");
    }
    records.forEach((row, index) => {
      const sequence = BigInt(index + 1);
      const envelope = decodeStoredCanonical(
        EventEnvelopeSchema,
        row.envelope,
        "stored Grant audit envelope is invalid");
      if (
        decodeSequence(row.seq) !== sequence ||
        envelope.seq !== sequence ||
        envelope.stream?.kind !== StreamKind.GRANT_AUDIT ||
        envelope.stream.scopeUid !== head?.host_uid ||
        envelope.event.case !== "grantAudit" ||
        !bytesEqual(row.envelope_sha256, sha256(row.envelope)) ||
        (
          row.actor_principal_uid !== null &&
          row.actor_principal_uid.length === 0
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Grant audit sequence or envelope binding is invalid");
      }
    });
    if (
      head !== null &&
      decodeSequence(head.last_seq) !== BigInt(records.length)
    ) {
      throw new DurableLedgerInvariantError("Grant audit head is invalid");
    }

    const projectedGrantAuditSequences = new Set<bigint>();
    const grants = ctx.database.query(
      `SELECT grant_uid, message, message_sha256, created_audit_seq,
              capability, principal_uid, participant_uid, decision, level,
              expires_seconds, expires_nanos, revoked,
              terminal_audit_seq, terminal_kind,
              natural_participant_uid, scope_kind, scope_key,
              current_audit_seq
       FROM grants ORDER BY grant_uid`).all() as Array<{
      grant_uid: string;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
      created_audit_seq: SQLiteBlob;
      capability: string;
      principal_uid: string;
      participant_uid: string | null;
      decision: number;
      level: number;
      expires_seconds: number | null;
      expires_nanos: number | null;
      revoked: number;
      terminal_audit_seq: SQLiteBlob | null;
      terminal_kind: number | null;
      natural_participant_uid: string | null;
      scope_kind: number | null;
      scope_key: SQLiteBlob | null;
      current_audit_seq: SQLiteBlob | null;
    }>;
    for (const row of grants) {
      const grant = decodeStoredCanonical(
        GrantSchema,
        row.message,
        "stored durable Grant is invalid");
      const scope = requireMessage(grant.scope, "stored durable Grant.scope");
      if (
        grant.grantUid !== row.grant_uid ||
        grant.capability !== row.capability ||
        grant.principalUid !== row.principal_uid ||
        (grant.participantUid ?? null) !== row.participant_uid ||
        grant.decision !== row.decision ||
        grant.level !== row.level ||
        (grant.revokedAt === undefined ? 0 : 1) !== row.revoked ||
        !sameTimestampColumns(
          grant.expiresAt,
          row.expires_seconds,
          row.expires_nanos) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        row.natural_participant_uid !== (grant.participantUid ?? "") ||
        row.scope_kind !== grantScopeKindCode(scope) ||
        row.scope_key === null ||
        !bytesEqual(
          row.scope_key,
          canonicalProtoBytes(GrantScopeSchema, scope)) ||
        row.current_audit_seq === null
      ) {
        throw new DurableLedgerInvariantError(
          "durable Grant projection or natural key is invalid");
      }
      const versions = ctx.database.query(
        `SELECT valid_from_audit_seq, valid_to_audit_seq, message, message_sha256
         FROM grant_versions WHERE grant_uid = ?
         ORDER BY valid_from_audit_seq`).all(row.grant_uid) as Array<{
        valid_from_audit_seq: SQLiteBlob;
        valid_to_audit_seq: SQLiteBlob | null;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
      }>;
      const latest = versions.at(-1);
      if (
        versions.length === 0 ||
        latest?.valid_to_audit_seq !== null ||
        !bytesEqual(latest.message, row.message) ||
        !bytesEqual(latest.message_sha256, row.message_sha256) ||
        !bytesEqual(latest.valid_from_audit_seq, row.current_audit_seq) ||
        !bytesEqual(versions[0]!.valid_from_audit_seq, row.created_audit_seq) ||
        (row.terminal_audit_seq === null) !== (row.terminal_kind === null) ||
        (
          row.terminal_audit_seq === null
            ? row.terminal_kind !== null
            : !bytesEqual(
              row.terminal_audit_seq,
              latest.valid_from_audit_seq)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "durable Grant version history is invalid");
      }
      let previousGrant: Grant | undefined;
      for (let index = 0; index < versions.length; index += 1) {
        const version = versions[index]!;
        const sequence = decodeSequence(version.valid_from_audit_seq);
        const snapshot = decodeStoredCanonical(
          GrantSchema,
          version.message,
          "stored Grant version is invalid");
        const record = records[Number(sequence - 1n)];
        const envelope = record === undefined
          ? undefined
          : decodeStoredCanonical(
            EventEnvelopeSchema,
            record.envelope,
            "stored Grant lifecycle audit is invalid");
        const kind = envelope?.event.case === "grantAudit"
          ? envelope.event.value.kind
          : undefined;
        const eventGrant = kind?.case === "grantCreated" ||
            kind?.case === "grantUpdated" ||
            kind?.case === "grantRevoked" ||
            kind?.case === "grantExpired"
          ? kind.value.grant
          : undefined;
        projectedGrantAuditSequences.add(sequence);
        if (
          !bytesEqual(version.message_sha256, sha256(version.message)) ||
          snapshot.grantUid !== row.grant_uid ||
          eventGrant === undefined ||
          !equals(GrantSchema, eventGrant, snapshot) ||
          (
            index === 0
              ? kind?.case !== "grantCreated"
              : previousGrant === undefined ||
                versions[index - 1]!.valid_to_audit_seq === null ||
                !bytesEqual(
                  versions[index - 1]!.valid_to_audit_seq!,
                  version.valid_from_audit_seq) ||
                (
                  kind?.case === "grantUpdated"
                    ? !sameGrantCreationLineage(previousGrant, snapshot) ||
                      snapshot.revokedAt !== undefined
                    : index !== versions.length - 1 ||
                      (
                        kind?.case !== "grantRevoked" &&
                        kind?.case !== "grantExpired"
                      ) ||
                      (
                        kind?.case === "grantExpired"
                          ? !equals(GrantSchema, previousGrant, snapshot)
                          : kind?.case === "grantRevoked" &&
                            !sameGrantBeforeRevocation(previousGrant, snapshot)
                      )
                )
          ) ||
          (
            index < versions.length - 1 &&
            version.valid_to_audit_seq === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "durable Grant lifecycle chain is invalid");
        }
        if (kind?.case === "grantExpired") {
          if (
            snapshot.expiresAt === undefined ||
            envelope?.emittedAt === undefined ||
            compareTimestamps(envelope.emittedAt, snapshot.expiresAt) < 0 ||
            envelope.participantUid !== undefined ||
            record?.actor_principal_uid !== null ||
            snapshot.revokedAt !== undefined ||
            row.terminal_kind !== 2
          ) {
            throw new DurableLedgerInvariantError(
              "durable Grant version history is invalid");
          }
        } else if (
          kind?.case === "grantRevoked" &&
          (
            snapshot.revokedAt === undefined ||
            row.terminal_kind !== 1
          )
        ) {
          throw new DurableLedgerInvariantError(
            "durable Grant version history is invalid");
        }
        previousGrant = snapshot;
      }
      if (row.terminal_kind === null) {
        requireLiveGrantTerminalFrameCapacity(ctx.database, ctx.grantAuditEventMaxFrameBytes, grant);
      }
    }
    let grantLifecycleAuditEventCount = 0;
    for (const record of records) {
      const envelope = decodeStoredCanonical(
        EventEnvelopeSchema,
        record.envelope,
        "stored Grant audit envelope is invalid");
      if (
        envelope.event.case === "grantAudit" &&
        (
          envelope.event.value.kind.case === "grantCreated" ||
          envelope.event.value.kind.case === "grantUpdated" ||
          envelope.event.value.kind.case === "grantRevoked" ||
          envelope.event.value.kind.case === "grantExpired"
        )
      ) {
        grantLifecycleAuditEventCount += 1;
        if (!projectedGrantAuditSequences.has(envelope.seq)) {
          throw new DurableLedgerInvariantError(
            "Grant lifecycle audit event lacks its exact projection");
        }
      }
    }
    if (
      grantLifecycleAuditEventCount !== projectedGrantAuditSequences.size
    ) {
      throw new DurableLedgerInvariantError(
        "Grant lifecycle audit and projection coverage differ");
    }

    const sessions = ctx.database.query(
      `SELECT autonomy_session_uid, approval_ask_uid, space_uid,
              delegate_principal_uid, delegate_participant_uid, state,
              expires_seconds, expires_nanos, message, message_sha256,
              immutable_start_sha256, started_audit_seq, ended_audit_seq
       FROM autonomy_sessions ORDER BY autonomy_session_uid`).all() as Array<{
      autonomy_session_uid: string;
      approval_ask_uid: string;
      space_uid: string;
      delegate_principal_uid: string;
      delegate_participant_uid: string;
      state: number;
      expires_seconds: number;
      expires_nanos: number;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
      immutable_start_sha256: SQLiteBlob;
      started_audit_seq: SQLiteBlob;
      ended_audit_seq: SQLiteBlob | null;
    }>;
    const projectedAutonomyAuditSequences = new Set<bigint>();
    for (const row of sessions) {
      projectedAutonomyAuditSequences.add(
        decodeSequence(row.started_audit_seq));
      const session = decodeStoredCanonical(
        AutonomySessionSchema,
        row.message,
        "stored AutonomySession is invalid");
      const started = records[
        Number(decodeSequence(row.started_audit_seq) - 1n)
      ];
      const event = started === undefined
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          started.envelope,
          "stored AutonomySession start audit is invalid");
      const links = ctx.database.query(
        `SELECT ordinal, grant_uid, source_kind, approval_grant_sha256
         FROM autonomy_session_grants
         WHERE autonomy_session_uid = ? ORDER BY ordinal`).all(row.autonomy_session_uid) as Array<{
        ordinal: number;
        grant_uid: string;
        source_kind: number;
        approval_grant_sha256: SQLiteBlob;
      }>;
      const liveness = ctx.database.query(
        `SELECT state, last_activity_seconds, last_activity_nanos,
                effective_deadline_seconds, effective_deadline_nanos,
                ended_seconds, ended_nanos, ended_by_principal_uid,
                current_message, current_message_sha256, revision_count,
                ended_audit_seq, current_audit_seq
         FROM autonomy_session_liveness
         WHERE autonomy_session_uid = ?`).get(row.autonomy_session_uid) as {
        state: number;
        last_activity_seconds: number;
        last_activity_nanos: number;
        effective_deadline_seconds: number;
        effective_deadline_nanos: number;
        ended_seconds: number | null;
        ended_nanos: number | null;
        ended_by_principal_uid: string | null;
        current_message: SQLiteBlob;
        current_message_sha256: SQLiteBlob;
        revision_count: number;
        ended_audit_seq: SQLiteBlob | null;
        current_audit_seq: SQLiteBlob | null;
      } | null;
      const liveSession = liveness === null
        ? undefined
        : decodeStoredCanonical(
          AutonomySessionSchema,
          liveness.current_message,
          "stored current AutonomySession is invalid");
      const effectiveDeadline = autonomySessionEffectiveDeadline(
        liveSession ?? session);
      const terminal = liveSession !== undefined &&
        (
          liveSession.state === AutonomyState.REVOKED ||
          liveSession.state === AutonomyState.EXPIRED
        );
      if (
        session.autonomySessionUid !== row.autonomy_session_uid ||
        session.spaceUid !== row.space_uid ||
        session.delegatePrincipalUid !== row.delegate_principal_uid ||
        session.delegateParticipantUid !== row.delegate_participant_uid ||
        session.state !== row.state ||
        !sameTimestampColumns(
          session.expiresAt,
          row.expires_seconds,
          row.expires_nanos) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        !bytesEqual(row.immutable_start_sha256, row.message_sha256) ||
        row.ended_audit_seq !== null ||
        liveness === null ||
        liveness.current_audit_seq === null ||
        liveSession === undefined ||
        liveness.state !== liveSession.state ||
        liveSession.autonomySessionUid !== session.autonomySessionUid ||
        liveSession.lastActivityAt === undefined ||
        !sameTimestampColumns(
          liveSession.lastActivityAt,
          liveness.last_activity_seconds,
          liveness.last_activity_nanos) ||
        !sameTimestampColumns(
          effectiveDeadline,
          liveness.effective_deadline_seconds,
          liveness.effective_deadline_nanos) ||
        !bytesEqual(
          liveness.current_message_sha256,
          sha256(liveness.current_message)) ||
        (
          terminal
            ? liveSession.endedAt === undefined ||
              !sameTimestampColumns(
                liveSession.endedAt,
                liveness.ended_seconds,
                liveness.ended_nanos) ||
              (liveSession.endedByPrincipalUid ?? null) !==
                liveness.ended_by_principal_uid ||
              liveness.revision_count < 2 ||
              liveness.ended_audit_seq === null ||
              (
                liveSession.state === AutonomyState.EXPIRED &&
                liveSession.endedByPrincipalUid !== undefined
              ) ||
              (
                liveSession.state === AutonomyState.REVOKED &&
                liveSession.endedByPrincipalUid === undefined
              )
            : liveSession.state !== AutonomyState.ACTIVE ||
              liveSession.endedAt !== undefined ||
              liveSession.endedByPrincipalUid !== undefined ||
              liveness.ended_seconds !== null ||
              liveness.ended_nanos !== null ||
              liveness.ended_by_principal_uid !== null ||
              liveness.revision_count < 1 ||
              liveness.ended_audit_seq !== null
        ) ||
        event?.event.case !== "grantAudit" ||
        event.event.value.kind.case !== "autonomySessionStarted" ||
        event.event.value.kind.value.session === undefined ||
        !equals(
          AutonomySessionSchema,
          event.event.value.kind.value.session,
          session) ||
        links.length !== session.grantUids.length ||
        links.some((link, index) =>
          link.ordinal !== index ||
          link.grant_uid !== session.grantUids[index] ||
          (link.source_kind !== 1 && link.source_kind !== 2)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "durable AutonomySession projection or start audit is invalid");
      }
      for (const link of links) {
        const grant = grants.find((candidate) =>
          candidate.grant_uid === link.grant_uid
        );
        const approvalVersion = grant === undefined
          ? null
          : ctx.database.query(
            `SELECT message_sha256 FROM grant_versions
             WHERE grant_uid = ? AND valid_from_audit_seq = ?`).get(grant.grant_uid, grant.created_audit_seq) as {
            message_sha256: SQLiteBlob;
          } | null;
        if (
          grant === undefined ||
          approvalVersion === null ||
          !bytesEqual(
            link.approval_grant_sha256,
            approvalVersion.message_sha256)
        ) {
          throw new DurableLedgerInvariantError(
            "AutonomySession Grant approval snapshot is invalid");
        }
      }
      const versions = ctx.database.query(
        `SELECT valid_from_audit_seq, valid_to_audit_seq, state,
                message, message_sha256
         FROM autonomy_session_versions
         WHERE autonomy_session_uid = ?
         ORDER BY valid_from_audit_seq`).all(row.autonomy_session_uid) as Array<{
        valid_from_audit_seq: SQLiteBlob;
        valid_to_audit_seq: SQLiteBlob | null;
        state: number;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
      }>;
      const endedSequence = liveness.ended_audit_seq === null
        ? undefined
        : decodeSequence(liveness.ended_audit_seq);
      const endedRecord = endedSequence === undefined
        ? undefined
        : records[Number(endedSequence - 1n)];
      const endedEnvelope = endedRecord === undefined
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          endedRecord.envelope,
          "stored AutonomySession end audit is invalid");
      const activities = ctx.database.query(
        `SELECT audit_seq, revision_count, kind, execution_lease_uid,
                source_seq, source_sha256, accepted_at,
                prior_message_sha256, current_message_sha256,
                effective_deadline_seconds, effective_deadline_nanos,
                refreshed, row_sha256
         FROM autonomy_session_activities
         WHERE autonomy_session_uid = ? ORDER BY revision_count`).all(row.autonomy_session_uid) as Array<{
        audit_seq: SQLiteBlob;
        revision_count: number;
        kind: number;
        execution_lease_uid: string;
        source_seq: SQLiteBlob;
        source_sha256: SQLiteBlob;
        accepted_at: SQLiteBlob;
        prior_message_sha256: SQLiteBlob;
        current_message_sha256: SQLiteBlob;
        effective_deadline_seconds: number;
        effective_deadline_nanos: number;
        refreshed: number;
        row_sha256: SQLiteBlob;
      }>;
      for (const version of versions) {
        requireAutonomySessionReadFrameCapacity(ctx.database, ctx.grantAuditEventMaxFrameBytes, 
          decodeStoredCanonical(
            AutonomySessionSchema,
            version.message,
            "stored AutonomySession version mirror is invalid"));
      }
      const activityVersionCount = versions.length - 1 - (terminal ? 1 : 0);
      const contiguousVersions = versions.every((version, index) =>
        bytesEqual(version.message_sha256, sha256(version.message)) &&
        decodeStoredCanonical(
            AutonomySessionSchema,
            version.message,
            "stored AutonomySession version mirror is invalid").state === version.state &&
        (
          index === versions.length - 1
            ? version.valid_to_audit_seq === null
            : version.valid_to_audit_seq !== null &&
              bytesEqual(
                version.valid_to_audit_seq,
                versions[index + 1]!.valid_from_audit_seq)
        )
      );
      const validActivities = activities.length === activityVersionCount &&
        activities.every((activity, index) => {
          const version = versions[index + 1]!;
          const priorSession = decodeStoredCanonical(
            AutonomySessionSchema,
            versions[index]!.message,
            "stored prior AutonomySession activity version is invalid");
          const currentSession = decodeStoredCanonical(
            AutonomySessionSchema,
            version.message,
            "stored AutonomySession activity version is invalid");
          const acceptedAt = decodeStoredCanonical(
            TimestampSchema,
            activity.accepted_at,
            "stored AutonomySession activity acceptance time is invalid");
          const priorActivityAt = requireMessage(
            priorSession.lastActivityAt,
            "prior AutonomySession.last_activity_at");
          const priorDeadline = autonomySessionEffectiveDeadline(priorSession);
          const expectedSession = clone(
            AutonomySessionSchema,
            priorSession);
          const expectedRefreshed =
            compareTimestamps(acceptedAt, priorActivityAt) > 0;
          if (expectedRefreshed) {
            expectedSession.lastActivityAt = clone(
              TimestampSchema,
              acceptedAt);
          }
          const expectedDeadline =
            autonomySessionEffectiveDeadline(expectedSession);
          const envelopeRow = records[
            Number(decodeSequence(activity.audit_seq) - 1n)
          ];
          const activityEnvelope = envelopeRow === undefined
            ? undefined
            : decodeStoredCanonical(
              EventEnvelopeSchema,
              envelopeRow.envelope,
              "stored AutonomySession activity audit is invalid");
          const activityEvent = activityEnvelope?.event.case === "grantAudit" &&
              activityEnvelope.event.value.kind.case ===
                "autonomySessionActivityRecorded"
            ? activityEnvelope.event.value.kind.value
            : undefined;
          return activity.revision_count === index + 2 &&
            bytesEqual(activity.audit_seq, version.valid_from_audit_seq) &&
            bytesEqual(activity.current_message_sha256, version.message_sha256) &&
            bytesEqual(
              activity.prior_message_sha256,
              versions[index]!.message_sha256) &&
            activityEvent?.session !== undefined &&
            equals(
              AutonomySessionSchema,
              activityEvent.session,
              currentSession) &&
            priorSession.state === AutonomyState.ACTIVE &&
            currentSession.state === AutonomyState.ACTIVE &&
            equals(
              AutonomySessionSchema,
              currentSession,
              expectedSession) &&
            compareTimestamps(acceptedAt, priorDeadline) < 0 &&
            activity.refreshed === (expectedRefreshed ? 1 : 0) &&
            sameTimestampColumns(
              expectedDeadline,
              activity.effective_deadline_seconds,
              activity.effective_deadline_nanos) &&
            activityEnvelope?.emittedAt !== undefined &&
            equals(TimestampSchema, activityEnvelope.emittedAt, acceptedAt) &&
            activityEvent.kind === activity.kind &&
            activityEvent.executionLeaseUid === activity.execution_lease_uid &&
            bytesEqual(activityEvent.sourceSha256, activity.source_sha256) &&
            (
              activity.kind === AutonomyActivityKind.LEASE_CONSUMED
                ? activityEvent.sourceSeq === undefined
                : activityEvent.sourceSeq !== undefined
            ) &&
            (activityEvent.sourceSeq ?? 0n) ===
              decodeSequence(activity.source_seq) &&
            bytesEqual(
              activity.row_sha256,
              framedSha256(
                "spaces.v1/autonomy-session-activity/1",
                [
                  activity.audit_seq,
                  Buffer.from(row.autonomy_session_uid, "utf8"),
                  encodeSequence(BigInt(activity.revision_count)),
                  Buffer.from([activity.kind]),
                  Buffer.from(activity.execution_lease_uid, "utf8"),
                  activity.source_seq,
                  activity.source_sha256,
                  activity.accepted_at,
                  activity.prior_message_sha256,
                  activity.current_message_sha256,
                  canonicalProtoBytes(
                    TimestampSchema,
                    create(TimestampSchema, {
                      seconds: BigInt(activity.effective_deadline_seconds),
                      nanos: activity.effective_deadline_nanos,
                    })),
                  Buffer.from([activity.refreshed]),
                ]));
        });
      for (const activity of activities) {
        projectedAutonomyAuditSequences.add(
          decodeSequence(activity.audit_seq));
      }
      const terminalPriorVersion = terminal ? versions.at(-2) : undefined;
      const terminalPriorSession = terminalPriorVersion === undefined
        ? undefined
        : decodeStoredCanonical(
          AutonomySessionSchema,
          terminalPriorVersion.message,
          "stored pre-terminal AutonomySession version is invalid");
      const terminalEnding = terminal
        ? ctx.database.query(
          `SELECT state, cutoff_at, actor_principal_uid,
                  actor_participant_uid, ended_audit_seq
           FROM autonomy_session_endings
           WHERE autonomy_session_uid = ?`).get(row.autonomy_session_uid) as {
          state: number;
          cutoff_at: SQLiteBlob;
          actor_principal_uid: string | null;
          actor_participant_uid: string | null;
          ended_audit_seq: SQLiteBlob;
        } | null
        : null;
      let validTerminalTransition = !terminal;
      if (
        terminal &&
        terminalPriorSession !== undefined &&
        liveSession !== undefined &&
        liveSession.endedAt !== undefined &&
        endedRecord !== undefined &&
        endedEnvelope !== undefined
      ) {
        const expectedTerminal = clone(
          AutonomySessionSchema,
          terminalPriorSession);
        expectedTerminal.state = liveSession.state;
        expectedTerminal.endedAt = clone(
          TimestampSchema,
          liveSession.endedAt);
        if (liveSession.state === AutonomyState.REVOKED) {
          expectedTerminal.endedByPrincipalUid =
            liveSession.endedByPrincipalUid;
        } else {
          delete expectedTerminal.endedByPrincipalUid;
        }
        validTerminalTransition =
          terminalPriorSession.state === AutonomyState.ACTIVE &&
          terminalPriorSession.endedAt === undefined &&
          terminalPriorSession.endedByPrincipalUid === undefined &&
          equals(AutonomySessionSchema, liveSession, expectedTerminal) &&
          endedEnvelope.emittedAt !== undefined &&
          equals(
            TimestampSchema,
            endedEnvelope.emittedAt,
            liveSession.endedAt) &&
          (
            liveSession.state === AutonomyState.REVOKED
              ? liveSession.endedByPrincipalUid !== undefined &&
                endedRecord.actor_principal_uid ===
                  liveSession.endedByPrincipalUid &&
                endedEnvelope.participantUid !== undefined
              : endedRecord.actor_principal_uid === null &&
                endedEnvelope.participantUid === undefined
          );
        if (validTerminalTransition && terminalEnding !== null) {
          const cutoffAt = decodeStoredCanonical(
            TimestampSchema,
            terminalEnding.cutoff_at,
            "stored AutonomySession terminal cutoff is invalid");
          validTerminalTransition =
            terminalEnding.state === liveSession.state &&
            bytesEqual(
              terminalEnding.ended_audit_seq,
              liveness.ended_audit_seq!) &&
            equals(TimestampSchema, cutoffAt, liveSession.endedAt) &&
            (
              liveSession.state === AutonomyState.REVOKED
                ? terminalEnding.actor_principal_uid ===
                    liveSession.endedByPrincipalUid &&
                  terminalEnding.actor_participant_uid ===
                    endedEnvelope.participantUid
                : terminalEnding.actor_principal_uid === null &&
                  terminalEnding.actor_participant_uid === null
            );
        }
      }
      if (endedSequence !== undefined) {
        projectedAutonomyAuditSequences.add(endedSequence);
      }
      if (
        versions.length !== liveness.revision_count ||
        !contiguousVersions ||
        !validActivities ||
        !validTerminalTransition ||
        !bytesEqual(versions[0]!.valid_from_audit_seq, row.started_audit_seq) ||
        !bytesEqual(versions[0]!.message, row.message) ||
        !bytesEqual(versions[0]!.message_sha256, row.message_sha256) ||
        (
          terminal
            ? !bytesEqual(
                liveness.current_audit_seq!,
                versions.at(-1)!.valid_from_audit_seq) ||
              versions.at(-2)!.valid_to_audit_seq === null ||
              decodeSequence(versions.at(-2)!.valid_to_audit_seq!) !==
                endedSequence ||
              decodeSequence(versions.at(-1)!.valid_from_audit_seq) !==
                endedSequence ||
              !bytesEqual(versions.at(-1)!.message, liveness.current_message) ||
              !bytesEqual(
                versions.at(-1)!.message_sha256,
                liveness.current_message_sha256) ||
              endedEnvelope?.event.case !== "grantAudit" ||
              endedEnvelope.event.value.kind.case !== "autonomySessionEnded" ||
              endedEnvelope.event.value.kind.value.session === undefined ||
              !equals(
                AutonomySessionSchema,
                endedEnvelope.event.value.kind.value.session,
                liveSession)
            : !bytesEqual(
                versions.at(-1)!.valid_from_audit_seq,
                liveness.current_audit_seq!) ||
              !bytesEqual(versions.at(-1)!.message, liveness.current_message) ||
              endedEnvelope !== undefined
        )
      ) {
        throw new DurableLedgerInvariantError(
          "AutonomySession version history is invalid");
      }
    }
    let autonomyAuditEventCount = 0;
    for (const record of records) {
      const envelope = decodeStoredCanonical(
        EventEnvelopeSchema,
        record.envelope,
        "stored Grant audit envelope is invalid");
      if (
        envelope.event.case === "grantAudit" &&
        (
          envelope.event.value.kind.case === "autonomySessionStarted" ||
          envelope.event.value.kind.case ===
            "autonomySessionActivityRecorded" ||
          envelope.event.value.kind.case === "autonomySessionEnded"
        )
      ) {
        autonomyAuditEventCount += 1;
        if (!projectedAutonomyAuditSequences.has(envelope.seq)) {
          throw new DurableLedgerInvariantError(
            "AutonomySession audit event lacks its exact projection");
        }
      }
    }
    if (
      autonomyAuditEventCount !== projectedAutonomyAuditSequences.size
    ) {
      throw new DurableLedgerInvariantError(
        "AutonomySession audit and projection coverage differ");
    }

    const leaseActivityMarkers = ctx.database.query(
      `SELECT lease.execution_lease_uid, lease.consumed_at,
              lease.autonomy_activity_required,
              authority.autonomy_session_uid
       FROM execution_leases AS lease
       LEFT JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = lease.execution_lease_uid`).all() as Array<{
      execution_lease_uid: string;
      consumed_at: SQLiteBlob | null;
      autonomy_activity_required: number;
      autonomy_session_uid: string | null;
    }>;
    const progressActivityMarkers = ctx.database.query(
      `SELECT progress.request, progress.autonomy_activity_required,
              authority.autonomy_session_uid
       FROM agent_turn_progress AS progress
       LEFT JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = progress.execution_lease_uid`).all() as Array<{
      request: SQLiteBlob;
      autonomy_activity_required: number;
      autonomy_session_uid: string | null;
    }>;
    const usageActivityMarkers = ctx.database.query(
      `SELECT report.settlement_after_revocation,
              report.autonomy_activity_required,
              authority.autonomy_session_uid
       FROM execution_lease_usage_reports AS report
       LEFT JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = report.execution_lease_uid`).all() as Array<{
      settlement_after_revocation: number;
      autonomy_activity_required: number;
      autonomy_session_uid: string | null;
    }>;
    const completionActivityMarkers = ctx.database.query(
      `SELECT completion.request, completion.autonomy_activity_required,
              lease.message AS lease_message,
              authority.autonomy_session_uid
       FROM execution_lease_completions AS completion
       JOIN execution_leases AS lease
         ON lease.execution_lease_uid = completion.execution_lease_uid
       LEFT JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = completion.execution_lease_uid`).all() as Array<{
      request: SQLiteBlob;
      autonomy_activity_required: number;
      lease_message: SQLiteBlob;
      autonomy_session_uid: string | null;
    }>;
    const semanticallyInvalidActivityMarker =
      leaseActivityMarkers.some((row) =>
        row.autonomy_activity_required !==
          (row.autonomy_session_uid !== null && row.consumed_at !== null ? 1 : 0)
      ) ||
      progressActivityMarkers.some((row) => {
        const request = decodeStoredCanonical(
          ReportAgentTurnProgressRequestSchema,
          row.request,
          "stored activity-qualified progress request is invalid");
        const progressCase = request.progress?.progress.case;
        let effectProgress: boolean;
        switch (progressCase) {
          case "heartbeat":
            effectProgress = false;
            break;
          case "partAdded":
          case "partDelta":
          case "partUpdated":
            effectProgress = true;
            break;
          default:
            throw new DurableLedgerInvariantError(
              "stored activity-qualified progress request has no recognized progress arm");
        }
        return row.autonomy_activity_required !==
          (row.autonomy_session_uid !== null && effectProgress ? 1 : 0);
      }) ||
      usageActivityMarkers.some((row) =>
        row.autonomy_activity_required !==
          (
              row.autonomy_session_uid !== null &&
                row.settlement_after_revocation === 0
            ? 1
            : 0
          )
      ) ||
      completionActivityMarkers.some((row) => {
        const request = decodeStoredCanonical(
          CompleteExecutionLeaseRequestSchema,
          row.request,
          "stored activity-qualified completion request is invalid");
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          row.lease_message,
          "stored activity-qualified completion lease is invalid");
        const completionOnlyUsage =
          lease.authority?.obligations?.reportUsage !== true &&
          request.finalLeaseCumulativeUsage !== undefined &&
          turnUsageHasNonzeroValue(request.finalLeaseCumulativeUsage);
        return row.autonomy_activity_required !==
          (
              row.autonomy_session_uid !== null && completionOnlyUsage
            ? 1
            : 0
          );
      });
    if (semanticallyInvalidActivityMarker) {
      throw new DurableLedgerInvariantError(
        "durable AutonomySession activity qualification is invalid");
    }
    const invalidActivityMarker = ctx.database.query(
      `SELECT 1 AS invalid
       FROM autonomy_session_activities AS activity
       LEFT JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = activity.execution_lease_uid
       WHERE authority.autonomy_session_uid IS NULL
          OR authority.autonomy_session_uid != activity.autonomy_session_uid
       UNION ALL
       SELECT 1 FROM execution_leases
       WHERE (autonomy_activity_required = 0) !=
             (autonomy_activity_audit_seq IS NULL)
       UNION ALL
       SELECT 1 FROM agent_turn_progress
       WHERE (autonomy_activity_required = 0) !=
             (autonomy_activity_audit_seq IS NULL)
       UNION ALL
       SELECT 1 FROM execution_lease_usage_reports
       WHERE (autonomy_activity_required = 0) !=
             (autonomy_activity_audit_seq IS NULL)
       UNION ALL
       SELECT 1 FROM execution_lease_completions
       WHERE (autonomy_activity_required = 0) !=
             (autonomy_activity_audit_seq IS NULL)
       LIMIT 1`).get() as { invalid: number } | null;
    if (invalidActivityMarker !== null) {
      throw new DurableLedgerInvariantError(
        "durable AutonomySession activity marker is invalid");
    }
    const invalidActivitySource = ctx.database.query(
      `SELECT 1 AS invalid
       FROM (
         SELECT lease.autonomy_activity_audit_seq AS audit_seq
         FROM execution_leases AS lease
         LEFT JOIN autonomy_session_activities AS activity
          ON activity.audit_seq = lease.autonomy_activity_audit_seq
          AND activity.execution_lease_uid = lease.execution_lease_uid
          AND activity.kind = 1
          AND activity.source_seq = zeroblob(8)
          AND activity.accepted_at = lease.consumed_at
         WHERE lease.autonomy_activity_required = 1
           AND activity.audit_seq IS NULL
         UNION ALL
         SELECT progress.autonomy_activity_audit_seq
         FROM agent_turn_progress AS progress
         LEFT JOIN autonomy_session_activities AS activity
           ON activity.audit_seq = progress.autonomy_activity_audit_seq
          AND activity.execution_lease_uid = progress.execution_lease_uid
          AND activity.kind = 2
          AND activity.source_seq = progress.progress_seq
          AND activity.source_sha256 = progress.request_sha256
          AND activity.accepted_at = progress.acknowledged_at
         WHERE progress.autonomy_activity_required = 1
           AND activity.audit_seq IS NULL
         UNION ALL
         SELECT report.autonomy_activity_audit_seq
         FROM execution_lease_usage_reports AS report
         LEFT JOIN autonomy_session_activities AS activity
           ON activity.audit_seq = report.autonomy_activity_audit_seq
          AND activity.execution_lease_uid = report.execution_lease_uid
          AND activity.kind = 3
          AND activity.source_sha256 = report.request_sha256
          AND activity.accepted_at = report.accounted_at
         WHERE report.autonomy_activity_required = 1
           AND activity.audit_seq IS NULL
         UNION ALL
         SELECT completion.autonomy_activity_audit_seq
         FROM execution_lease_completions AS completion
         LEFT JOIN autonomy_session_activities AS activity
           ON activity.audit_seq = completion.autonomy_activity_audit_seq
          AND activity.execution_lease_uid = completion.execution_lease_uid
          AND activity.kind = 4
          AND activity.source_seq = completion.committed_space_ledger_seq
          AND activity.source_sha256 = completion.request_sha256
          AND activity.accepted_at = completion.completed_at
         WHERE completion.autonomy_activity_required = 1
           AND activity.audit_seq IS NULL
         UNION ALL
         SELECT activity.audit_seq
         FROM autonomy_session_activities AS activity
         WHERE CASE activity.kind
           WHEN 1 THEN NOT EXISTS (
             SELECT 1 FROM execution_leases AS lease
             WHERE lease.execution_lease_uid =
                     activity.execution_lease_uid
               AND lease.autonomy_activity_required = 1
               AND lease.autonomy_activity_audit_seq = activity.audit_seq
           )
           WHEN 2 THEN NOT EXISTS (
             SELECT 1 FROM agent_turn_progress AS progress
             WHERE progress.execution_lease_uid =
                     activity.execution_lease_uid
               AND progress.autonomy_activity_required = 1
               AND progress.autonomy_activity_audit_seq = activity.audit_seq
           )
           WHEN 3 THEN NOT EXISTS (
             SELECT 1 FROM execution_lease_usage_reports AS report
             WHERE report.execution_lease_uid =
                     activity.execution_lease_uid
               AND report.autonomy_activity_required = 1
               AND report.autonomy_activity_audit_seq = activity.audit_seq
           )
           WHEN 4 THEN NOT EXISTS (
             SELECT 1 FROM execution_lease_completions AS completion
             WHERE completion.execution_lease_uid =
                     activity.execution_lease_uid
               AND completion.autonomy_activity_required = 1
               AND completion.autonomy_activity_audit_seq =
                     activity.audit_seq
           )
           ELSE 1
         END
       )
       LIMIT 1`).get() as { invalid: number } | null;
    if (invalidActivitySource !== null) {
      throw new DurableLedgerInvariantError(
        "durable AutonomySession activity source projection is invalid");
    }
    const consumeActivities = ctx.database.query(
      `SELECT activity.source_sha256, lease.execution_lease_uid,
              lease.worker_ref, lease.nonce, lease.host_signature
       FROM autonomy_session_activities AS activity
       JOIN execution_leases AS lease
         ON lease.execution_lease_uid = activity.execution_lease_uid
       WHERE activity.kind = 1`).all() as Array<{
      source_sha256: SQLiteBlob;
      execution_lease_uid: string;
      worker_ref: string;
      nonce: SQLiteBlob;
      host_signature: SQLiteBlob;
    }>;
    if (consumeActivities.some((activity) =>
      !bytesEqual(
        activity.source_sha256,
        sha256(canonicalProtoBytes(
          ConsumeExecutionLeaseRequestSchema,
          create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid: activity.execution_lease_uid,
            workerRef: activity.worker_ref,
            nonce: activity.nonce,
            hostSignature: activity.host_signature,
          }))))
    )) {
      throw new DurableLedgerInvariantError(
        "durable AutonomySession consume activity source is invalid");
    }
    const usageActivities = ctx.database.query(
      `SELECT activity.source_seq, report.response
       FROM autonomy_session_activities AS activity
       JOIN execution_lease_usage_reports AS report
         ON report.autonomy_activity_audit_seq = activity.audit_seq
       WHERE activity.kind = 3`).all() as Array<{
      source_seq: SQLiteBlob;
      response: SQLiteBlob;
    }>;
    if (usageActivities.some((activity) => {
      const response = decodeStoredCanonical(
        ReportUsageResponseSchema,
        activity.response,
        "stored AutonomySession usage activity response is invalid");
      return response.attribution === undefined ||
        decodeSequence(activity.source_seq) !==
          BigInt(response.attribution.usageRevisionCount);
    })) {
      throw new DurableLedgerInvariantError(
        "durable AutonomySession usage activity source is invalid");
    }

    const endings = ctx.database.query(
      `SELECT autonomy_session_uid, state, reason_kind, cutoff_at,
              actor_principal_uid, actor_participant_uid,
              grant_count, grant_set_sha256, lease_count, lease_set_sha256,
              terminal_session_sha256, ended_audit_seq, ending_sha256
       FROM autonomy_session_endings ORDER BY autonomy_session_uid`).all() as Array<{
      autonomy_session_uid: string;
      state: number;
      reason_kind: number;
      cutoff_at: SQLiteBlob;
      actor_principal_uid: string | null;
      actor_participant_uid: string | null;
      grant_count: number;
      grant_set_sha256: SQLiteBlob;
      lease_count: number;
      lease_set_sha256: SQLiteBlob;
      terminal_session_sha256: SQLiteBlob;
      ended_audit_seq: SQLiteBlob;
      ending_sha256: SQLiteBlob;
    }>;
    for (const ending of endings) {
      const cutoffAt = decodeStoredCanonical(
        TimestampSchema,
        ending.cutoff_at,
        "stored autonomy session cutoff is invalid");
      const liveness = ctx.database.query(
        `SELECT state, current_message, current_message_sha256,
                ended_audit_seq
         FROM autonomy_session_liveness
         WHERE autonomy_session_uid = ?`).get(ending.autonomy_session_uid) as {
        state: number;
        current_message: SQLiteBlob;
        current_message_sha256: SQLiteBlob;
        ended_audit_seq: SQLiteBlob | null;
      } | null;
      const grantRows = ctx.database.query(
        `SELECT ordinal, grant_uid, terminal_kind,
                prior_message_sha256, terminal_message_sha256,
                audit_seq, row_sha256
         FROM autonomy_session_grant_terminations
         WHERE autonomy_session_uid = ? ORDER BY ordinal`).all(ending.autonomy_session_uid) as Array<{
        ordinal: number;
        grant_uid: string;
        terminal_kind: number;
        prior_message_sha256: SQLiteBlob;
        terminal_message_sha256: SQLiteBlob;
        audit_seq: SQLiteBlob;
        row_sha256: SQLiteBlob;
      }>;
      const leaseRows = ctx.database.query(
        `SELECT ordinal, execution_lease_uid, prior_state, terminal_state,
                reason_ref, worker_generation, interruption_sha256,
                recovery_cancellation_request_sha256,
                recovery_cleanup_proof_sha256,
                row_sha256
         FROM autonomy_session_lease_invalidations
         WHERE autonomy_session_uid = ? ORDER BY ordinal`).all(ending.autonomy_session_uid) as Array<{
        ordinal: number;
        execution_lease_uid: string;
        prior_state: number;
        terminal_state: number;
        reason_ref: string;
        worker_generation: SQLiteBlob | null;
        interruption_sha256: SQLiteBlob | null;
        recovery_cancellation_request_sha256: SQLiteBlob | null;
        recovery_cleanup_proof_sha256: SQLiteBlob | null;
        row_sha256: SQLiteBlob;
      }>;
      const grantSetSha256 = framedSha256(
        "spaces.v1/autonomy-session-ending-grants/1",
        grantRows.map((grant, ordinal) => {
          const source = ctx.database.query(
            `SELECT source_kind, approval_grant_sha256
             FROM autonomy_session_grants
             WHERE autonomy_session_uid = ? AND grant_uid = ?`).get(ending.autonomy_session_uid, grant.grant_uid) as {
            source_kind: number;
            approval_grant_sha256: SQLiteBlob;
          } | null;
          const currentGrant = grants.find((candidate) =>
            candidate.grant_uid === grant.grant_uid
          );
          const predecessor = ctx.database.query(
            `SELECT message_sha256
             FROM grant_versions
             WHERE grant_uid = ? AND valid_to_audit_seq = ?`).get(grant.grant_uid, grant.audit_seq) as {
            message_sha256: SQLiteBlob;
          } | null;
          const expectedRowSha256 = framedSha256(
            "spaces.v1/autonomy-session-grant-termination/1",
            [
              Buffer.from(ending.autonomy_session_uid, "utf8"),
              Buffer.from(grant.grant_uid, "utf8"),
              Buffer.from([grant.terminal_kind]),
              grant.prior_message_sha256,
              grant.terminal_message_sha256,
              grant.audit_seq,
            ]);
          if (
            grant.ordinal !== ordinal ||
            source?.source_kind !== 2 ||
            predecessor === null ||
            !bytesEqual(
              predecessor.message_sha256,
              grant.prior_message_sha256) ||
            currentGrant === undefined ||
            currentGrant.terminal_kind !== grant.terminal_kind ||
            currentGrant.terminal_audit_seq === null ||
            !bytesEqual(currentGrant.terminal_audit_seq, grant.audit_seq) ||
            !bytesEqual(
              currentGrant.message_sha256,
              grant.terminal_message_sha256) ||
            !bytesEqual(grant.row_sha256, expectedRowSha256)
          ) {
            throw new DurableLedgerInvariantError(
              "autonomy session Grant termination is invalid");
          }
          return Buffer.from(`${grant.grant_uid}\0${grant.terminal_kind}\0${
            Buffer.from(grant.terminal_message_sha256).toString("hex")
          }`, "utf8");
        }));
      const recoveryWitnessesPresent = leaseRows.some((lease) =>
        lease.recovery_cancellation_request_sha256 !== null
      );
      const leaseSetSha256 = framedSha256(
        recoveryWitnessesPresent
          ? "spaces.v1/autonomy-session-ending-leases/2"
          : "spaces.v1/autonomy-session-ending-leases/1",
        leaseRows.map((lease, ordinal) => {
          const leaseRow = ctx.database.query(
            "SELECT state FROM execution_leases WHERE execution_lease_uid = ?").get(lease.execution_lease_uid) as { state: number } | null;
          const authorityRelation = ctx.database.query(
            `SELECT 1 AS related
             FROM execution_lease_autonomy_authority AS authority
             WHERE authority.execution_lease_uid = ? AND (
               authority.autonomy_session_uid = ? OR EXISTS (
                 SELECT 1
                 FROM execution_lease_autonomy_grants AS lease_grant
                 JOIN autonomy_session_grants AS session_grant
                   ON session_grant.grant_uid = lease_grant.grant_uid
                 WHERE lease_grant.execution_lease_uid =
                         authority.execution_lease_uid
                   AND session_grant.autonomy_session_uid = ?
                   AND session_grant.source_kind = 2
               )
             )`).get(
            lease.execution_lease_uid,
            ending.autonomy_session_uid,
            ending.autonomy_session_uid) as { related: number } | null;
          const interruption = ctx.database.query(
            `SELECT prior_state, state, reason_ref, worker_generation,
                    interruption_sha256
             FROM execution_lease_interruptions
             WHERE execution_lease_uid = ?`).get(lease.execution_lease_uid) as {
            prior_state: number;
            state: number;
            reason_ref: string;
            worker_generation: SQLiteBlob | null;
            interruption_sha256: SQLiteBlob | null;
          } | null;
          const teardown = ctx.database.query(
            `SELECT worker_generation, terminal_state,
                    ending_sha256, request_sha256,
                    native_proof, observed_at, confirmed_at, receipt_sha256
             FROM autonomy_generation_teardowns
             WHERE execution_lease_uid = ?`).get(lease.execution_lease_uid) as {
            worker_generation: SQLiteBlob;
            terminal_state: number;
            ending_sha256: SQLiteBlob;
            request_sha256: SQLiteBlob;
            native_proof: SQLiteBlob | null;
            observed_at: SQLiteBlob | null;
            confirmed_at: SQLiteBlob | null;
            receipt_sha256: SQLiteBlob | null;
          } | null;
          const recoveryCancellation = ctx.database.query(
            `SELECT cleanup_proof_sha256, requesting_participant_uid,
                    request_version, attribution_kind, state, reason_ref,
                    idempotency_key, request_sha256, request,
                    pending_worker_generation
             FROM recovery_successor_cancellations
             WHERE successor_execution_lease_uid = ?`).get(lease.execution_lease_uid) as {
            cleanup_proof_sha256: SQLiteBlob;
            requesting_participant_uid: string | null;
            request_version: number;
            attribution_kind: number;
            state: number;
            reason_ref: string;
            idempotency_key: string;
            request_sha256: SQLiteBlob;
            request: SQLiteBlob;
            pending_worker_generation: SQLiteBlob | null;
          } | null;
          const recoveryWitness =
            lease.recovery_cancellation_request_sha256 !== null &&
            lease.recovery_cleanup_proof_sha256 !== null;
          const expectedRowSha256 = framedSha256(
            recoveryWitness
              ? "spaces.v1/autonomy-session-lease-invalidation/2"
              : "spaces.v1/autonomy-session-lease-invalidation/1",
            [
              Buffer.from(ending.autonomy_session_uid, "utf8"),
              Buffer.from(lease.execution_lease_uid, "utf8"),
              Buffer.from(
                `${lease.prior_state}\0${lease.terminal_state}\0${
                  lease.reason_ref
                }`,
                "utf8"),
              lease.worker_generation ?? new Uint8Array(),
              lease.interruption_sha256 ?? new Uint8Array(),
              ...(recoveryWitness
                ? [
                  lease.recovery_cancellation_request_sha256!,
                  lease.recovery_cleanup_proof_sha256!,
                ]
                : []),
            ]);
          const parsedTeardown = teardown === null
            ? undefined
            : lgcFindAutonomyGenerationTeardown(ctx, 
              lease.execution_lease_uid);
          const teardownReceiptValid =
            parsedTeardown === undefined ||
            !isAutonomyGenerationTeardownReceipt(parsedTeardown) ||
            bytesEqual(
              parsedTeardown.receiptSha256,
              framedSha256(
                "spaces.v1/autonomy-generation-teardown-receipt/1",
                [
                  Buffer.from(
                    parsedTeardown.autonomySessionUid,
                    "utf8"),
                  Buffer.from(parsedTeardown.executionLeaseUid, "utf8"),
                  encodeSequence(parsedTeardown.workerGeneration),
                  Buffer.from([parsedTeardown.terminalState]),
                  parsedTeardown.endingSha256,
                  parsedTeardown.requestSha256,
                  parsedTeardown.nativeProof,
                  canonicalProtoBytes(
                    TimestampSchema,
                    parsedTeardown.observedAt),
                  canonicalProtoBytes(
                    TimestampSchema,
                    parsedTeardown.confirmedAt),
                ]));
          let recoveryValid = false;
          if (recoveryWitness && recoveryCancellation !== null) {
            const proof = lgcFindRecoverySuccessorCleanupProof(ctx, 
              lease.execution_lease_uid);
            const requestFields: RecoverySuccessorCancellationRequestFields = {
              successorExecutionLeaseUid: lease.execution_lease_uid,
              cleanupProofSha256:
                Uint8Array.from(recoveryCancellation.cleanup_proof_sha256),
              ...(recoveryCancellation.attribution_kind === 2
                ? { systemAttributed: true }
                : recoveryCancellation.requesting_participant_uid === null
                ? {}
                : {
                  requestingParticipantUid:
                    recoveryCancellation.requesting_participant_uid,
                }),
              state: recoveryCancellation.state,
              reasonRef: recoveryCancellation.reason_ref,
              idempotencyKey: recoveryCancellation.idempotency_key,
            };
            let canonicalRequest: Uint8Array | undefined;
            try {
              canonicalRequest =
                canonicalRecoverySuccessorCancellationRequest(requestFields);
            } catch {
              canonicalRequest = undefined;
            }
            const pending = lgcFindRecoverySuccessorPendingGenerationTeardown(ctx, 
                lease.execution_lease_uid);
            recoveryValid =
              proof !== undefined &&
              canonicalRequest !== undefined &&
              bytesEqual(
                proof.proofSha256,
                recoveryCancellation.cleanup_proof_sha256) &&
              recoveryCancellation.request_version ===
                (recoveryCancellation.attribution_kind === 2 ? 2 : 1) &&
              recoveryCancellation.state === lease.terminal_state &&
              recoveryCancellation.reason_ref === lease.reason_ref &&
              bytesEqual(
                recoveryCancellation.cleanup_proof_sha256,
                lease.recovery_cleanup_proof_sha256!) &&
              bytesEqual(
                recoveryCancellation.request_sha256,
                lease.recovery_cancellation_request_sha256!) &&
              bytesEqual(recoveryCancellation.request, canonicalRequest) &&
              bytesEqual(
                recoveryCancellation.request_sha256,
                sha256(canonicalRequest)) &&
              (
                recoveryCancellation.pending_worker_generation === null
                  ? lease.worker_generation === null && pending === undefined
                  : lease.worker_generation !== null &&
                    bytesEqual(
                      recoveryCancellation.pending_worker_generation,
                      lease.worker_generation) &&
                    pending?.workerGeneration ===
                      decodeSequence(lease.worker_generation)
              );
          }
          const ordinaryValid =
            !recoveryWitness &&
            lease.recovery_cancellation_request_sha256 === null &&
            lease.recovery_cleanup_proof_sha256 === null &&
            recoveryCancellation === null &&
            interruption !== null &&
            interruption.prior_state === lease.prior_state &&
            interruption.state === lease.terminal_state &&
            interruption.reason_ref === lease.reason_ref &&
            (
              lease.prior_state === ExecutionLeaseState.CONSUMED
                ? nullableBytesEqual(
                  interruption.worker_generation,
                  lease.worker_generation) &&
                  nullableBytesEqual(
                    interruption.interruption_sha256,
                    lease.interruption_sha256) &&
                  teardown === null
                : lease.prior_state === ExecutionLeaseState.ISSUED &&
                  interruption.worker_generation === null &&
                  interruption.interruption_sha256 === null &&
                  (
                    lease.worker_generation === null
                      ? teardown === null
                      : teardown !== null &&
                        bytesEqual(
                          teardown.worker_generation,
                          lease.worker_generation) &&
                        teardown.terminal_state === lease.terminal_state &&
                        bytesEqual(
                          teardown.ending_sha256,
                          ending.ending_sha256) &&
                        bytesEqual(
                          teardown.request_sha256,
                          framedSha256(
                            "spaces.v1/autonomy-generation-teardown-request/1",
                            [
                              Buffer.from(
                                ending.autonomy_session_uid,
                                "utf8"),
                              Buffer.from(
                                lease.execution_lease_uid,
                                "utf8"),
                              lease.worker_generation,
                              Buffer.from([lease.terminal_state]),
                              ending.ending_sha256,
                            ]))
                  )
            );
          if (
            lease.ordinal !== ordinal ||
            authorityRelation === null ||
            leaseRow?.state !== lease.terminal_state ||
            (
              recoveryWitness
                ? interruption !== null || teardown !== null || !recoveryValid
                : !ordinaryValid
            ) ||
            !teardownReceiptValid ||
            !bytesEqual(lease.row_sha256, expectedRowSha256)
          ) {
            throw new DurableLedgerInvariantError(
              "autonomy session lease invalidation is invalid");
          }
          return recoveryWitnessesPresent
            ? Buffer.concat([
              Buffer.from(`${lease.execution_lease_uid}\0${
                lease.prior_state
              }\0${lease.terminal_state}\0${lease.reason_ref}\0`, "utf8"),
              lease.recovery_cancellation_request_sha256 ?? new Uint8Array(),
              Buffer.from([0]),
              lease.recovery_cleanup_proof_sha256 ?? new Uint8Array(),
            ])
            : Buffer.from(`${lease.execution_lease_uid}\0${
              lease.prior_state
            }\0${lease.terminal_state}\0${lease.reason_ref}`, "utf8");
        }));
      const endedSequence = decodeSequence(ending.ended_audit_seq);
      const expectedEndingSha256 = framedSha256(
        "spaces.v1/autonomy-session-ending/1",
        [
          Buffer.from(ending.autonomy_session_uid, "utf8"),
          ending.terminal_session_sha256,
          canonicalProtoBytes(TimestampSchema, cutoffAt),
          grantSetSha256,
          leaseSetSha256,
          ending.ended_audit_seq,
        ]);
      if (
        liveness === null ||
        liveness.state !== ending.state ||
        liveness.ended_audit_seq === null ||
        !bytesEqual(liveness.ended_audit_seq, ending.ended_audit_seq) ||
        !bytesEqual(
          liveness.current_message_sha256,
          ending.terminal_session_sha256) ||
        ending.grant_count !== grantRows.length ||
        ending.lease_count !== leaseRows.length ||
        !bytesEqual(ending.grant_set_sha256, grantSetSha256) ||
        !bytesEqual(ending.lease_set_sha256, leaseSetSha256) ||
        !bytesEqual(ending.ending_sha256, expectedEndingSha256) ||
        (ending.reason_kind === 1) !==
          (ending.state === AutonomyState.REVOKED) ||
        (ending.reason_kind !== 1) !==
          (ending.state === AutonomyState.EXPIRED) ||
        (ending.reason_kind === 1) !==
          (
            ending.actor_principal_uid !== null &&
            ending.actor_participant_uid !== null
          ) ||
        endedSequence === 0n
      ) {
        throw new DurableLedgerInvariantError(
          "autonomy session ending witness is invalid");
      }
    }
    const terminalLivenessCount = (
      ctx.database.query(
        `SELECT COUNT(*) AS count
         FROM autonomy_session_liveness
         WHERE state IN (?, ?)`).get(AutonomyState.REVOKED, AutonomyState.EXPIRED) as { count: number }
    ).count;
    if (terminalLivenessCount !== endings.length) {
      throw new DurableLedgerInvariantError(
        "terminal AutonomySession lacks one ending witness");
    }
    const leakedLiveAuthority = ctx.database.query(
      `SELECT lease.execution_lease_uid
       FROM execution_leases AS lease
       JOIN execution_lease_autonomy_authority AS authority
         ON authority.execution_lease_uid = lease.execution_lease_uid
       WHERE lease.state IN (?, ?) AND (
         EXISTS (
           SELECT 1
           FROM autonomy_session_endings AS ending
           WHERE ending.autonomy_session_uid =
                   authority.autonomy_session_uid
         ) OR EXISTS (
           SELECT 1
           FROM execution_lease_autonomy_grants AS lease_grant
           JOIN autonomy_session_grants AS session_grant
             ON session_grant.grant_uid = lease_grant.grant_uid
            AND session_grant.source_kind = 2
           JOIN autonomy_session_endings AS ending
             ON ending.autonomy_session_uid =
                session_grant.autonomy_session_uid
           WHERE lease_grant.execution_lease_uid =
                   lease.execution_lease_uid
         )
       )
       LIMIT 1`).get(
      ExecutionLeaseState.ISSUED,
      ExecutionLeaseState.CONSUMED) as { execution_lease_uid: string } | null;
    if (leakedLiveAuthority !== null) {
      throw new DurableLedgerInvariantError(
        "terminal AutonomySession retained live lease authority");
    }

    const approvals = ctx.database.query(
      "SELECT * FROM autonomy_ask_approvals ORDER BY ask_uid").all() as Array<Record<string, unknown>>;
    if (approvals.length !== sessions.length) {
      throw new DurableLedgerInvariantError(
        "AutonomySession approval lineage is incomplete");
    }
    for (const raw of approvals) {
      const askUid = String(raw.ask_uid);
      const sessionUid = String(raw.autonomy_session_uid);
      const sessionRow = sessions.find((candidate) =>
        candidate.autonomy_session_uid === sessionUid &&
        candidate.approval_ask_uid === askUid
      );
      const ask = readRequired(ctx.database, "asks", "ask_uid", askUid, AskSchema);
      const selectedOptionKey = String(raw.selected_option_key);
      const approval = ask.detail.case === "approval" &&
          ask.detail.value.approval.case === "autonomy"
        ? ask.detail.value.approval.value
        : undefined;
      const variant = approval?.variants.find((candidate) =>
        candidate.optionKey === selectedOptionKey
      );
      const resolvedSeq = decodeSequence(raw.resolved_seq as SQLiteBlob);
      const ledger = ctx.database.query(
        "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq = ?").get(String(raw.space_uid), raw.resolved_seq as SQLiteBlob) as {
        envelope: SQLiteBlob;
      } | null;
      const ledgerEnvelope = ledger === null
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          ledger.envelope,
          "stored autonomy Ask resolution envelope is invalid");
      const startedSeq = decodeSequence(
        raw.session_started_audit_seq as SQLiteBlob);
      const promptSeq = decodeSequence(
        raw.prompt_resolved_audit_seq as SQLiteBlob);
      const prompt = records[Number(promptSeq - 1n)];
      const promptEnvelope = prompt === undefined
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          prompt.envelope,
          "stored autonomy PromptResolved audit is invalid");
      if (
        sessionRow === undefined ||
        approval === undefined ||
        variant === undefined ||
        ask.state !== AskState.ANSWERED ||
        ask.resolution?.outcome.case !== "answer" ||
        ask.resolution.outcome.value.selectedOptionKey !== selectedOptionKey ||
        ask.resolution.outcome.value.detail.case !== "autonomy" ||
        ask.resolution.outcome.value.detail.value.autonomySessionUid !==
          sessionUid ||
        !bytesEqual(
          raw.ask_sha256 as SQLiteBlob,
          sha256(canonicalProtoBytes(AskSchema, ask))) ||
        !bytesEqual(
          raw.variant_sha256 as SQLiteBlob,
          sha256(canonicalProtoBytes(AutonomyApprovalVariantSchema, variant))) ||
        !bytesEqual(
          raw.subject_sha256 as SQLiteBlob,
          autonomyApprovalSubjectSha256(
            approval,
            variant,
            selectedOptionKey)) ||
        ledgerEnvelope?.seq !== resolvedSeq ||
        ledgerEnvelope.event.case !== "ledger" ||
        ledgerEnvelope.event.value.event.case !== "askResolved" ||
        startedSeq !== decodeSequence(sessionRow.started_audit_seq) ||
        promptEnvelope?.event.case !== "grantAudit" ||
        promptEnvelope.event.value.kind.case !== "promptResolved" ||
        promptEnvelope.event.value.kind.value.askUid !== askUid ||
        !bytesEqual(
          raw.decision_sha256 as SQLiteBlob,
          autonomyApprovalDecisionSha256({
            askUid,
            sessionUid,
            resolvedSeq,
            selectedOptionKey,
            askSha256: raw.ask_sha256 as SQLiteBlob,
            variantSha256: raw.variant_sha256 as SQLiteBlob,
            subjectSha256: raw.subject_sha256 as SQLiteBlob,
            approvalDigestSha256:
              raw.approval_digest_sha256 as SQLiteBlob,
            securityRevisionSha256:
              raw.security_revision_sha256 as SQLiteBlob,
            evaluationRevisionSha256:
              raw.evaluation_revision_sha256 as SQLiteBlob,
            sessionStartedAuditSeq: startedSeq,
            promptResolvedAuditSeq: promptSeq,
          }))
      ) {
        throw new DurableLedgerInvariantError(
          "durable autonomy Ask approval lineage is invalid");
      }
    }
    const resultRows = ctx.database.query(
      `SELECT principal_uid, idempotency_key, request_identity_sha256,
              result, ask_uid
       FROM autonomy_answer_results
       ORDER BY principal_uid, idempotency_key`).all() as Array<{
      principal_uid: string;
      idempotency_key: string;
      request_identity_sha256: SQLiteBlob;
      result: SQLiteBlob;
      ask_uid: string;
    }>;
    const resultAskUids = new Set<string>();
    for (const row of resultRows) {
      const response = decodeStoredCanonical(
        AnswerAskResponseSchema,
        row.result,
        "stored autonomy AnswerAsk result is invalid");
      if (
        row.principal_uid.length === 0 ||
        row.idempotency_key.length === 0 ||
        row.request_identity_sha256.byteLength !== 32 ||
        response.ask?.askUid !== row.ask_uid ||
        response.ask.state !== AskState.ANSWERED ||
        resultAskUids.has(row.ask_uid)
      ) {
        throw new DurableLedgerInvariantError(
          "stored autonomy AnswerAsk journal is invalid");
      }
      resultAskUids.add(row.ask_uid);
    }
    const deliveryRows = ctx.database.query(
      `SELECT ask_uid, autonomy_session_uid, committed_mode,
              queued_at, delivery_sha256, delivered_at
       FROM autonomy_answer_deliveries ORDER BY ask_uid`).all() as Array<{
      ask_uid: string;
      autonomy_session_uid: string | null;
      committed_mode: number;
      queued_at: SQLiteBlob;
      delivery_sha256: SQLiteBlob;
      delivered_at: SQLiteBlob | null;
    }>;
    const deliveryByAsk = new Map(deliveryRows.map((row) => [row.ask_uid, row]));
    for (const row of deliveryRows) {
      const queuedAt = decodeStoredCanonical(
        TimestampSchema,
        row.queued_at,
        "stored autonomy answer delivery time is invalid");
      if (
        row.committed_mode !== AnswerCommitMode.FORK_RESUME ||
        (
          row.autonomy_session_uid !== null &&
          !sessions.some((session) =>
            session.autonomy_session_uid === row.autonomy_session_uid &&
            session.approval_ask_uid === row.ask_uid
          )
        ) ||
        !bytesEqual(
          row.delivery_sha256,
          autonomyAnswerDeliverySha256(
            row.ask_uid,
            row.autonomy_session_uid ?? undefined,
            AnswerCommitMode.FORK_RESUME,
            queuedAt)) ||
        (
          row.delivered_at !== null &&
          decodeStoredCanonical(
            TimestampSchema,
            row.delivered_at,
            "stored autonomy delivery completion time is invalid") === undefined
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored autonomy answer delivery is invalid");
      }
    }
    const autonomyAsks = ctx.database.query(
      "SELECT message FROM asks ORDER BY ask_uid").all() as Array<{ message: SQLiteBlob }>;
    for (const row of autonomyAsks) {
      const ask = decodeStoredCanonical(
        AskSchema,
        row.message,
        "stored Ask is invalid during autonomy approval audit");
      if (
        ask.kind !== AskKind.APPROVAL ||
        ask.detail.case !== "approval" ||
        ask.detail.value.approval.case !== "autonomy" ||
        ask.state === AskState.PENDING
      ) {
        continue;
      }
      if (ask.state === AskState.CANCELLED) continue;
      const delivery = deliveryByAsk.get(ask.askUid);
      const answer = ask.resolution?.outcome.case === "answer"
        ? ask.resolution.outcome.value
        : undefined;
      const approving = answer?.selectedOptionKey !== "deny" &&
        ask.state === AskState.ANSWERED;
      const matchingApproval = approvals.find((approval) =>
        String(approval.ask_uid) === ask.askUid
      );
      const promptCount = records.filter((record) => {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          record.envelope,
          "stored Grant audit envelope is invalid");
        return envelope.event.case === "grantAudit" &&
          envelope.event.value.kind.case === "promptResolved" &&
          envelope.event.value.kind.value.askUid === ask.askUid;
      }).length;
      if (
        delivery === undefined ||
        promptCount !== 1 ||
        (ask.state === AskState.ANSWERED) !== resultAskUids.has(ask.askUid) ||
        approving !== (matchingApproval !== undefined) ||
        (
          approving &&
          delivery.autonomy_session_uid !==
            String(matchingApproval!.autonomy_session_uid)
        ) ||
        (
          !approving &&
          delivery.autonomy_session_uid !== null
        )
      ) {
        throw new DurableLedgerInvariantError(
          "terminal autonomy Ask lacks exact approval, audit, journal, or delivery truth");
      }
    }
    validateGrantAuditQueryProjectionInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes, records);
  }
