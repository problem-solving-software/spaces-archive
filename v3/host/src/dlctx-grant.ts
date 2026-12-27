
import {
  clone,
  equals,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Grant,
  SecurityProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  requireVerifiedWorkerGenerationTeardown,
  type VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";

import {
  bytesEqual,
  canonicalSql,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  requireUID,
  sha256,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  executionLeaseRow,
} from "./durable-space-ledger-validators.ts";

import {
  ledgerFindGrant,
  ledgerFindGrantAuthorizationScope,
  ledgerFindGrantExpiryGenerationTeardown,
  ledgerFindGrantGenerationTeardown,
  ledgerGrantAuditEventMaxFrameBytes,
  ledgerGrantSecurityProfile,
  ledgerListGrantAuditPage,
  ledgerListGrantPage,
  ledgerListPendingGrantExpiryGenerationTeardowns,
  ledgerListPendingGrantGenerationTeardowns,
  ledgerMaxGrantPageSize,
  ledgerReplayCreateGrantEnforcement,
  ledgerReplayGrantAskAnswerIdempotent,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableGrantAskAnswerResult,
  DurableGrantCreationOutcome,
  DurableWorkActor,
  GrantAuditPage,
  GrantAuditPageQuery,
  GrantExpiryGenerationTeardownReceipt,
  GrantExpiryGenerationTeardownRequest,
  GrantGenerationTeardownReceipt,
  GrantGenerationTeardownRequest,
  GrantPage,
  GrantPageQuery,
} from "./durable-space-ledger.ts";

import {
  lgcFindExecutionLeaseInterruption,
} from "./dlctx-lease.ts";
import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcGrantAuditEventMaxFrameBytes(
  ctx: lgcCtx,

): number | undefined {
    return ledgerGrantAuditEventMaxFrameBytes(ctx.database, ctx.grantAuditEventMaxFrameBytes);
  }

export function lgcMaxGrantPageSize(
  ctx: lgcCtx,

): number {
    return ledgerMaxGrantPageSize(ctx.database);
  }

export function lgcGrantSecurityProfile(
  ctx: lgcCtx,

): SecurityProfile {
    return ledgerGrantSecurityProfile(ctx.database, ctx.grantEvaluatorAuthority);
  }

export function lgcListPendingGrantGenerationTeardowns(
  ctx: lgcCtx,

): readonly GrantGenerationTeardownRequest[] {
    return ledgerListPendingGrantGenerationTeardowns(ctx.database);
  }

export function lgcFindGrantGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
): GrantGenerationTeardownRequest | GrantGenerationTeardownReceipt |
    undefined {
    return ledgerFindGrantGenerationTeardown(ctx.database, executionLeaseUid);
  }

export function lgcConfirmGrantGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): GrantGenerationTeardownReceipt {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const trusted = requireVerifiedWorkerGenerationTeardown(teardown);
    const confirmedAt = timestamp(at);
    const transaction = ctx.database.transaction(() => {
      const current = lgcFindGrantGenerationTeardown(ctx, executionLeaseUid);
      if (current === undefined) {
        throw new DurableLedgerInvariantError(
          "Grant generation teardown request is missing");
      }
      if (
        trusted.workerGeneration !== current.workerGeneration ||
        !bytesEqual(
          trusted.teardownRequestSha256,
          current.requestSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant generation teardown proof conflicts");
      }
      if ("receiptSha256" in current) return current;
      const receiptSha256 = framedSha256(
        "spaces.v1/grant-generation-teardown-receipt/1",
        [
          Buffer.from(current.grantUid, "utf8"),
          Buffer.from(executionLeaseUid, "utf8"),
          encodeSequence(current.workerGeneration),
          current.revocationSha256,
          current.requestSha256,
          trusted.nativeProof,
          canonicalProtoBytes(TimestampSchema, confirmedAt),
          canonicalProtoBytes(TimestampSchema, confirmedAt),
        ]);
      const changed = ctx.database.query(
        `UPDATE grant_generation_teardowns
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
          "Grant generation teardown confirmation CAS lost");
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

export function lgcListPendingGrantExpiryGenerationTeardowns(
  ctx: lgcCtx,

): readonly GrantExpiryGenerationTeardownRequest[] {
    return ledgerListPendingGrantExpiryGenerationTeardowns(ctx.database);
  }

export function lgcFindGrantExpiryGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
): GrantExpiryGenerationTeardownRequest |
    GrantExpiryGenerationTeardownReceipt | undefined {
    return ledgerFindGrantExpiryGenerationTeardown(ctx.database, executionLeaseUid);
  }

export function lgcConfirmGrantExpiryGenerationTeardown(
  ctx: lgcCtx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): GrantExpiryGenerationTeardownReceipt {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const trusted = requireVerifiedWorkerGenerationTeardown(teardown);
    const confirmedAt = timestamp(at);
    const transaction = ctx.database.transaction(() => {
      const current = lgcFindGrantExpiryGenerationTeardown(ctx, 
        executionLeaseUid);
      if (current === undefined) {
        throw new DurableLedgerInvariantError(
          "Grant expiry generation teardown request is missing");
      }
      if (
        trusted.workerGeneration !== current.workerGeneration ||
        !bytesEqual(
          trusted.teardownRequestSha256,
          current.requestSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant expiry generation teardown proof conflicts");
      }
      if ("receiptSha256" in current) return current;
      const receiptSha256 = framedSha256(
        "spaces.v1/grant-expiry-generation-teardown-receipt/1",
        [
          encodeSequence(current.batchSequence),
          Buffer.from(executionLeaseUid, "utf8"),
          encodeSequence(current.workerGeneration),
          current.expirySha256,
          current.requestSha256,
          trusted.nativeProof,
          canonicalProtoBytes(TimestampSchema, confirmedAt),
          canonicalProtoBytes(TimestampSchema, confirmedAt),
        ]);
      const changed = ctx.database.query(
        `UPDATE grant_expiry_generation_teardowns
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
          "Grant expiry generation teardown confirmation CAS lost");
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

export function lgcListGrantAuditPage(
  ctx: lgcCtx,
  query: GrantAuditPageQuery,
): GrantAuditPage {
    return ledgerListGrantAuditPage(ctx.database, query);
  }

export function lgcReplayGrantAskAnswerIdempotent(
  ctx: lgcCtx,
  request: AnswerAskRequest,
  principalUid: string,
): DurableGrantAskAnswerResult | undefined {
    return ledgerReplayGrantAskAnswerIdempotent(ctx.database, request, principalUid);
  }

export function lgcFindGrantAuthorizationScope(
  ctx: lgcCtx,
  grantUid: string,
): { readonly hostWide: true } | { readonly spaceUid: string } | undefined {
    return ledgerFindGrantAuthorizationScope(ctx.database, grantUid);
  }

export function lgcFindGrant(
  ctx: lgcCtx,
  grantUid: string,
): Grant | undefined {
    return ledgerFindGrant(ctx.database, grantUid);
  }

export function lgcListGrantPage(
  ctx: lgcCtx,
  query: GrantPageQuery,
): GrantPage {
    return ledgerListGrantPage(ctx.database, query);
  }

export function lgcReplayCreateGrantEnforcement(
  ctx: lgcCtx,
  request: CreateGrantRequest,
  actor: DurableWorkActor,
): DurableGrantCreationOutcome | undefined {
    return ledgerReplayCreateGrantEnforcement(ctx.database, request, actor);
  }

export function lgcValidateGrantRevocationJournalsInsideTransaction(
  ctx: lgcCtx,

): void {
    const expectedObjects = new Map<string, {
      readonly type: "index" | "trigger";
      readonly sql: string;
    }>([
      [
        "grant_revocation_cutoff_lease",
        {
          type: "index",
          sql: `CREATE INDEX grant_revocation_cutoff_lease
                ON grant_revocation_lease_cutoffs(execution_lease_uid)`,
        },
      ],
      ...[
        ["grant_revocation_batches_update", "BEFORE UPDATE",
          "Grant revocation batch is immutable"],
        ["grant_revocation_batches_delete", "BEFORE DELETE",
          "Grant revocation batch is append-only"],
        ["grant_revocation_lease_cutoffs_update", "BEFORE UPDATE",
          "Grant revocation lease cutoff is immutable"],
        ["grant_revocation_lease_cutoffs_delete", "BEFORE DELETE",
          "Grant revocation lease cutoff is append-only"],
        ["grant_generation_teardowns_delete", "BEFORE DELETE",
          "Grant generation teardown is append-only"],
      ].map(([name, operation, message]) => [
        name!,
        {
          type: "trigger" as const,
          sql: `CREATE TRIGGER ${name} ${operation} ON ${
            name!.startsWith("grant_generation")
              ? "grant_generation_teardowns"
              : name!.startsWith("grant_revocation_batches")
              ? "grant_revocation_batches"
              : "grant_revocation_lease_cutoffs"
          } BEGIN SELECT RAISE(ABORT, '${message}'); END`,
        },
      ] as const),
      [
        "grant_generation_teardowns_update",
        {
          type: "trigger",
          sql: `CREATE TRIGGER grant_generation_teardowns_update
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
                END`,
        },
      ],
    ]);
    const objects = ctx.database.query(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name LIKE 'grant_revocation_%'
          OR name LIKE 'grant_generation_teardowns_%'
       ORDER BY name`).all() as Array<{
      type: string;
      name: string;
      sql: string | null;
    }>;
    const byName = new Map(objects.map((object) => [object.name, object]));
    for (const [name, expected] of expectedObjects) {
      const actual = byName.get(name);
      if (
        actual?.type !== expected.type ||
        canonicalSql(actual.sql) !== canonicalSql(expected.sql)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant revocation journal schema is invalid");
      }
    }

    const batches = ctx.database.query(
      `SELECT grant_uid, audit_seq, actor_principal_uid,
              actor_participant_uid, cutoff_at, terminal_grant_sha256,
              lease_count, lease_set_sha256, revocation_sha256
       FROM grant_revocation_batches ORDER BY grant_uid`).all() as Array<{
      grant_uid: string;
      audit_seq: SQLiteBlob;
      actor_principal_uid: string;
      actor_participant_uid: string;
      cutoff_at: SQLiteBlob;
      terminal_grant_sha256: SQLiteBlob;
      lease_count: number;
      lease_set_sha256: SQLiteBlob;
      revocation_sha256: SQLiteBlob;
    }>;
    for (const batch of batches) {
      const grant = readRequired(ctx.database, 
        "grants",
        "grant_uid",
        batch.grant_uid,
        GrantSchema);
      const cutoffAt = decodeStoredCanonical(
        TimestampSchema,
        batch.cutoff_at,
        "stored Grant revocation cutoff_at is invalid");
      const audit = ctx.database.query(
        `SELECT envelope, actor_principal_uid
         FROM grant_audit_records WHERE seq = ?`).get(batch.audit_seq) as {
        envelope: SQLiteBlob;
        actor_principal_uid: string | null;
      } | null;
      const envelope = audit === null
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          audit.envelope,
          "stored Grant revocation audit is invalid");
      if (
        grant.revokedAt === undefined ||
        grant.revokedByPrincipalUid !== batch.actor_principal_uid ||
        !equals(TimestampSchema, grant.revokedAt, cutoffAt) ||
        !bytesEqual(
          batch.terminal_grant_sha256,
          sha256(canonicalProtoBytes(GrantSchema, grant))) ||
        audit?.actor_principal_uid !== batch.actor_principal_uid ||
        envelope?.event.case !== "grantAudit" ||
        envelope.event.value.kind.case !== "grantRevoked" ||
        envelope.event.value.kind.value.grant === undefined ||
        !equals(
          GrantSchema,
          envelope.event.value.kind.value.grant,
          grant)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Grant revocation batch is invalid");
      }
      const cutoffs = ctx.database.query(
        `SELECT ordinal, execution_lease_uid, prior_state, terminal_state,
                worker_generation, interruption_sha256,
                recovery_cancellation_request_sha256,
                recovery_cleanup_proof_sha256, row_sha256
         FROM grant_revocation_lease_cutoffs
         WHERE grant_uid = ? ORDER BY ordinal`).all(batch.grant_uid) as Array<{
        ordinal: number;
        execution_lease_uid: string;
        prior_state: number;
        terminal_state: number;
        worker_generation: SQLiteBlob | null;
        interruption_sha256: SQLiteBlob | null;
        recovery_cancellation_request_sha256: SQLiteBlob | null;
        recovery_cleanup_proof_sha256: SQLiteBlob | null;
        row_sha256: SQLiteBlob;
      }>;
      const rowDigests = cutoffs.map((cutoff, ordinal) => {
        const leaseRow = executionLeaseRow(ctx.database, 
          cutoff.execution_lease_uid);
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          leaseRow.message,
          "stored Grant revocation lease is invalid");
        const workerGeneration = cutoff.worker_generation === null
          ? undefined
          : decodeSequence(cutoff.worker_generation);
        const recovery =
          cutoff.recovery_cancellation_request_sha256 !== null;
        if (
          cutoff.ordinal !== ordinal ||
          !lease.authorizingGrantUids.includes(batch.grant_uid) ||
          leaseRow.state !== ExecutionLeaseState.REVOKED ||
          cutoff.terminal_state !== ExecutionLeaseState.REVOKED ||
          !(
            cutoff.prior_state === ExecutionLeaseState.ISSUED ||
            cutoff.prior_state === ExecutionLeaseState.CONSUMED
          ) ||
          (recovery !==
            (cutoff.recovery_cleanup_proof_sha256 !== null)) ||
          (recovery && cutoff.interruption_sha256 !== null)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant revocation lease cutoff is invalid");
        }
        if (recovery) {
          const stored = ctx.database.query(
            `SELECT request_sha256, cleanup_proof_sha256
             FROM recovery_successor_cancellations
             WHERE successor_execution_lease_uid = ?`).get(cutoff.execution_lease_uid) as {
            request_sha256: SQLiteBlob;
            cleanup_proof_sha256: SQLiteBlob;
          } | null;
          if (
            stored === null ||
            !bytesEqual(
              stored.request_sha256,
              cutoff.recovery_cancellation_request_sha256!) ||
            !bytesEqual(
              stored.cleanup_proof_sha256,
              cutoff.recovery_cleanup_proof_sha256!)
          ) {
            throw new DurableLedgerInvariantError(
              "stored Grant recovery cutoff is invalid");
          }
        } else {
          const interruption = lgcFindExecutionLeaseInterruption(ctx, 
            cutoff.execution_lease_uid);
          if (
            cutoff.prior_state === ExecutionLeaseState.CONSUMED
              ? interruption === undefined ||
                cutoff.interruption_sha256 === null ||
                !bytesEqual(
                  interruption.interruptionSha256,
                  cutoff.interruption_sha256)
              : interruption !== undefined ||
                cutoff.interruption_sha256 !== null
          ) {
            throw new DurableLedgerInvariantError(
              "stored Grant interruption cutoff is invalid");
          }
        }
        const digest = framedSha256(
          recovery
            ? "spaces.v1/grant-revocation-lease-cutoff/2"
            : "spaces.v1/grant-revocation-lease-cutoff/1",
          [
            Buffer.from(batch.grant_uid, "utf8"),
            Buffer.from(cutoff.execution_lease_uid, "utf8"),
            Buffer.from(
              `${cutoff.prior_state}\0${cutoff.terminal_state}`,
              "utf8"),
            workerGeneration === undefined
              ? new Uint8Array()
              : encodeSequence(workerGeneration),
            cutoff.interruption_sha256 ?? new Uint8Array(),
            ...(recovery
              ? [
                cutoff.recovery_cancellation_request_sha256!,
                cutoff.recovery_cleanup_proof_sha256!,
              ]
              : []),
          ]);
        if (!bytesEqual(cutoff.row_sha256, digest)) {
          throw new DurableLedgerInvariantError(
            "stored Grant revocation cutoff digest is invalid");
        }
        const teardown = lgcFindGrantGenerationTeardown(ctx, 
          cutoff.execution_lease_uid);
        const expectsTeardown =
          cutoff.prior_state === ExecutionLeaseState.ISSUED &&
          workerGeneration !== undefined &&
          !recovery;
        if (expectsTeardown !== (teardown !== undefined)) {
          throw new DurableLedgerInvariantError(
            "stored Grant generation teardown coverage is invalid");
        }
        return digest;
      });
      const leaseSetSha256 = framedSha256(
        "spaces.v1/grant-revocation-lease-set/1",
        rowDigests);
      const revocationSha256 = framedSha256(
        "spaces.v1/grant-revocation/1",
        [
          Buffer.from(batch.grant_uid, "utf8"),
          batch.terminal_grant_sha256,
          batch.audit_seq,
          batch.cutoff_at,
          Buffer.from(batch.actor_principal_uid, "utf8"),
          Buffer.from(batch.actor_participant_uid, "utf8"),
          leaseSetSha256,
        ]);
      if (
        cutoffs.length !== batch.lease_count ||
        !bytesEqual(batch.lease_set_sha256, leaseSetSha256) ||
        !bytesEqual(batch.revocation_sha256, revocationSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Grant revocation set digest is invalid");
      }
      for (const teardown of ctx.database.query(
        `SELECT execution_lease_uid FROM grant_generation_teardowns
         WHERE grant_uid = ? ORDER BY execution_lease_uid`).all(batch.grant_uid) as Array<{ execution_lease_uid: string }>) {
        const parsed = lgcFindGrantGenerationTeardown(ctx, 
          teardown.execution_lease_uid)!;
        const expectedRequest = framedSha256(
          "spaces.v1/grant-generation-teardown-request/1",
          [
            Buffer.from(batch.grant_uid, "utf8"),
            Buffer.from(parsed.executionLeaseUid, "utf8"),
            encodeSequence(parsed.workerGeneration),
            revocationSha256,
          ]);
        if (
          !bytesEqual(parsed.revocationSha256, revocationSha256) ||
          !bytesEqual(parsed.requestSha256, expectedRequest)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant generation teardown binding is invalid");
        }
      }
    }
  }

export function lgcValidateGrantExpiryJournalInsideTransaction(
  ctx: lgcCtx,

): void {
    const expectedObjects = new Map<string, {
      readonly type: "index" | "trigger";
      readonly sql: string;
    }>([
      [
        "grant_expiry_cutoff_lease",
        {
          type: "index",
          sql: `CREATE INDEX grant_expiry_cutoff_lease
                ON grant_expiry_lease_cutoffs(execution_lease_uid)`,
        },
      ],
      ...[
        ["grant_expiry_journal_state_update", "grant_expiry_journal_state",
          "BEFORE UPDATE", "Grant expiry journal state is immutable"],
        ["grant_expiry_journal_state_delete", "grant_expiry_journal_state",
          "BEFORE DELETE", "Grant expiry journal state is append-only"],
        ["grant_expiry_batches_update", "grant_expiry_batches",
          "BEFORE UPDATE", "Grant expiry batch is immutable"],
        ["grant_expiry_batches_delete", "grant_expiry_batches",
          "BEFORE DELETE", "Grant expiry batch is append-only"],
        ["grant_expiry_batch_grants_update", "grant_expiry_batch_grants",
          "BEFORE UPDATE", "Grant expiry batch Grant is immutable"],
        ["grant_expiry_batch_grants_delete", "grant_expiry_batch_grants",
          "BEFORE DELETE", "Grant expiry batch Grant is append-only"],
        ["grant_expiry_lease_cutoffs_update", "grant_expiry_lease_cutoffs",
          "BEFORE UPDATE", "Grant expiry lease cutoff is immutable"],
        ["grant_expiry_lease_cutoffs_delete", "grant_expiry_lease_cutoffs",
          "BEFORE DELETE", "Grant expiry lease cutoff is append-only"],
        ["grant_expiry_lease_causes_update", "grant_expiry_lease_causes",
          "BEFORE UPDATE", "Grant expiry lease cause is immutable"],
        ["grant_expiry_lease_causes_delete", "grant_expiry_lease_causes",
          "BEFORE DELETE", "Grant expiry lease cause is append-only"],
        ["grant_expiry_generation_teardowns_delete",
          "grant_expiry_generation_teardowns", "BEFORE DELETE",
          "Grant expiry generation teardown is append-only"],
      ].map(([name, table, operation, message]) => [
        name!,
        {
          type: "trigger" as const,
          sql: `CREATE TRIGGER ${name} ${operation} ON ${table}
                BEGIN SELECT RAISE(ABORT, '${message}'); END`,
        },
      ] as const),
      [
        "grant_expiry_generation_teardowns_update",
        {
          type: "trigger",
          sql: `CREATE TRIGGER grant_expiry_generation_teardowns_update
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
                END`,
        },
      ],
    ]);
    const objects = ctx.database.query(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name LIKE 'grant_expiry_%'
       ORDER BY name`).all() as Array<{
      type: string;
      name: string;
      sql: string | null;
    }>;
    const byName = new Map(objects.map((object) => [object.name, object]));
    for (const [name, expected] of expectedObjects) {
      const actual = byName.get(name);
      if (
        actual?.type !== expected.type ||
        canonicalSql(actual.sql) !== canonicalSql(expected.sql)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant expiry journal schema is invalid");
      }
    }
    const state = ctx.database.query(
      `SELECT minimum_audit_seq
       FROM grant_expiry_journal_state WHERE singleton = 1`).get() as { minimum_audit_seq: SQLiteBlob } | null;
    if (
      state === null ||
      state.minimum_audit_seq.byteLength !== 8 ||
      decodeSequence(state.minimum_audit_seq) < 1n
    ) {
      throw new DurableLedgerInvariantError(
        "Grant expiry journal state is invalid");
    }
    const batches = ctx.database.query(
      `SELECT batch_seq, last_audit_seq, cutoff_at,
              grant_count, grant_set_sha256,
              lease_count, lease_set_sha256, expiry_sha256
       FROM grant_expiry_batches ORDER BY batch_seq`).all() as Array<{
      batch_seq: SQLiteBlob;
      last_audit_seq: SQLiteBlob;
      cutoff_at: SQLiteBlob;
      grant_count: number;
      grant_set_sha256: SQLiteBlob;
      lease_count: number;
      lease_set_sha256: SQLiteBlob;
      expiry_sha256: SQLiteBlob;
    }>;
    for (const batch of batches) {
      const cutoffAt = decodeStoredCanonical(
        TimestampSchema,
        batch.cutoff_at,
        "stored Grant expiry cutoff_at is invalid");
      const grants = ctx.database.query(
        `SELECT ordinal, grant_uid, audit_seq,
                terminal_grant_sha256, row_sha256
         FROM grant_expiry_batch_grants
         WHERE batch_seq = ? ORDER BY ordinal`).all(batch.batch_seq) as Array<{
        ordinal: number;
        grant_uid: string;
        audit_seq: SQLiteBlob;
        terminal_grant_sha256: SQLiteBlob;
        row_sha256: SQLiteBlob;
      }>;
      const grantDigests = grants.map((row, ordinal) => {
        const stored = ctx.database.query(
          `SELECT message, message_sha256, terminal_kind,
                  terminal_audit_seq
           FROM grants WHERE grant_uid = ?`).get(row.grant_uid) as {
          message: SQLiteBlob;
          message_sha256: SQLiteBlob;
          terminal_kind: number | null;
          terminal_audit_seq: SQLiteBlob | null;
        } | null;
        const grant = stored === null
          ? undefined
          : decodeStoredCanonical(
            GrantSchema,
            stored.message,
            "stored Grant expiry Grant is invalid");
        const audit = ctx.database.query(
          `SELECT envelope, actor_principal_uid
           FROM grant_audit_records WHERE seq = ?`).get(row.audit_seq) as {
          envelope: SQLiteBlob;
          actor_principal_uid: string | null;
        } | null;
        const envelope = audit === null
          ? undefined
          : decodeStoredCanonical(
            EventEnvelopeSchema,
            audit.envelope,
            "stored Grant expiry audit is invalid");
        if (
          row.ordinal !== ordinal ||
          grant === undefined ||
          grant.grantUid !== row.grant_uid ||
          grant.revokedAt !== undefined ||
          grant.expiresAt === undefined ||
          compareTimestamps(grant.expiresAt, cutoffAt) > 0 ||
          stored!.terminal_kind !== 2 ||
          stored!.terminal_audit_seq === null ||
          !bytesEqual(stored!.terminal_audit_seq, row.audit_seq) ||
          !bytesEqual(stored!.message_sha256, row.terminal_grant_sha256) ||
          !bytesEqual(sha256(stored!.message), row.terminal_grant_sha256) ||
          audit?.actor_principal_uid !== null ||
          envelope?.participantUid !== undefined ||
          envelope?.event.case !== "grantAudit" ||
          envelope.event.value.kind.case !== "grantExpired" ||
          envelope.event.value.kind.value.grant === undefined ||
          !equals(
            GrantSchema,
            envelope.event.value.kind.value.grant,
            grant)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry batch Grant is invalid");
        }
        const digest = framedSha256(
          "spaces.v1/grant-expiry-grant/1",
          [
            Buffer.from(row.grant_uid, "utf8"),
            row.audit_seq,
            row.terminal_grant_sha256,
          ]);
        if (!bytesEqual(row.row_sha256, digest)) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry Grant digest is invalid");
        }
        return digest;
      });
      const cutoffs = ctx.database.query(
        `SELECT ordinal, execution_lease_uid, prior_state,
                terminal_state, reason_ref, worker_generation,
                interruption_sha256,
                recovery_cancellation_request_sha256,
                recovery_cleanup_proof_sha256,
                cause_set_sha256, row_sha256
         FROM grant_expiry_lease_cutoffs
         WHERE batch_seq = ? ORDER BY ordinal`).all(batch.batch_seq) as Array<{
        ordinal: number;
        execution_lease_uid: string;
        prior_state: number;
        terminal_state: number;
        reason_ref: string;
        worker_generation: SQLiteBlob | null;
        interruption_sha256: SQLiteBlob | null;
        recovery_cancellation_request_sha256: SQLiteBlob | null;
        recovery_cleanup_proof_sha256: SQLiteBlob | null;
        cause_set_sha256: SQLiteBlob;
        row_sha256: SQLiteBlob;
      }>;
      const leaseDigests = cutoffs.map((row, ordinal) => {
        const leaseRow = executionLeaseRow(ctx.database, row.execution_lease_uid);
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          leaseRow.message,
          "stored Grant expiry lease is invalid");
        const causes = ctx.database.query(
          `SELECT cause.cause_ordinal, cause.grant_ordinal,
                  batch_grant.grant_uid
           FROM grant_expiry_lease_causes AS cause
           JOIN grant_expiry_batch_grants AS batch_grant
             ON batch_grant.batch_seq = cause.batch_seq
            AND batch_grant.ordinal = cause.grant_ordinal
           WHERE cause.batch_seq = ? AND cause.lease_ordinal = ?
           ORDER BY cause.cause_ordinal`).all(batch.batch_seq, ordinal) as Array<{
          cause_ordinal: number;
          grant_ordinal: number;
          grant_uid: string;
        }>;
        if (
          row.ordinal !== ordinal ||
          leaseRow.state !== ExecutionLeaseState.EXPIRED ||
          row.terminal_state !== ExecutionLeaseState.EXPIRED ||
          row.reason_ref !== "lease_expired" ||
          !(
            row.prior_state === ExecutionLeaseState.ISSUED ||
            row.prior_state === ExecutionLeaseState.CONSUMED
          ) ||
          causes.length === 0 ||
          causes.some((cause, causeOrdinal) =>
            cause.cause_ordinal !== causeOrdinal ||
            grants[cause.grant_ordinal]?.grant_uid !== cause.grant_uid ||
            !lease.authorizingGrantUids.includes(cause.grant_uid)
          )
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry lease cutoff is invalid");
        }
        const causeSetSha256 = framedSha256(
          "spaces.v1/grant-expiry-lease-causes/1",
          causes.map((cause) => Buffer.from(cause.grant_uid, "utf8")));
        const recovery =
          row.recovery_cancellation_request_sha256 !== null;
        if (
          !bytesEqual(row.cause_set_sha256, causeSetSha256) ||
          recovery !== (row.recovery_cleanup_proof_sha256 !== null) ||
          (recovery && row.interruption_sha256 !== null)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry lease causes are invalid");
        }
        if (recovery) {
          const stored = ctx.database.query(
            `SELECT request_version, attribution_kind, state, reason_ref,
                    request_sha256, cleanup_proof_sha256
             FROM recovery_successor_cancellations
             WHERE successor_execution_lease_uid = ?`).get(row.execution_lease_uid) as {
            request_version: number;
            attribution_kind: number;
            state: number;
            reason_ref: string;
            request_sha256: SQLiteBlob;
            cleanup_proof_sha256: SQLiteBlob;
          } | null;
          if (
            stored === null ||
            stored.request_version !== 2 ||
            stored.attribution_kind !== 2 ||
            stored.state !== ExecutionLeaseState.EXPIRED ||
            stored.reason_ref !== "lease_expired" ||
            !bytesEqual(
              stored.request_sha256,
              row.recovery_cancellation_request_sha256!) ||
            !bytesEqual(
              stored.cleanup_proof_sha256,
              row.recovery_cleanup_proof_sha256!)
          ) {
            throw new DurableLedgerInvariantError(
              "stored Grant expiry recovery cutoff is invalid");
          }
        } else {
          const interruption = lgcFindExecutionLeaseInterruption(ctx, 
            row.execution_lease_uid);
          if (
            row.prior_state === ExecutionLeaseState.CONSUMED
              ? interruption === undefined ||
                interruption.requestingParticipantUid !== undefined ||
                interruption.interruption?.reasonRef !== "lease_expired" ||
                row.interruption_sha256 === null ||
                !bytesEqual(
                  interruption.interruptionSha256,
                  row.interruption_sha256)
              : interruption !== undefined ||
                row.interruption_sha256 !== null
          ) {
            throw new DurableLedgerInvariantError(
              "stored Grant expiry interruption is invalid");
          }
        }
        const workerGeneration = row.worker_generation === null
          ? undefined
          : decodeSequence(row.worker_generation);
        const digest = framedSha256(
          recovery
            ? "spaces.v1/grant-expiry-lease-cutoff/2"
            : "spaces.v1/grant-expiry-lease-cutoff/1",
          [
            batch.batch_seq,
            Buffer.from(row.execution_lease_uid, "utf8"),
            Buffer.from(
              `${row.prior_state}\0${row.terminal_state}\0${row.reason_ref}`,
              "utf8"),
            workerGeneration === undefined
              ? new Uint8Array()
              : encodeSequence(workerGeneration),
            row.interruption_sha256 ?? new Uint8Array(),
            causeSetSha256,
            ...(recovery
              ? [
                row.recovery_cancellation_request_sha256!,
                row.recovery_cleanup_proof_sha256!,
              ]
              : []),
          ]);
        if (!bytesEqual(row.row_sha256, digest)) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry lease digest is invalid");
        }
        const teardown = lgcFindGrantExpiryGenerationTeardown(ctx, 
          row.execution_lease_uid);
        const expectsTeardown =
          row.prior_state === ExecutionLeaseState.ISSUED &&
          workerGeneration !== undefined &&
          !recovery;
        if (expectsTeardown !== (teardown !== undefined)) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry generation teardown coverage is invalid");
        }
        return digest;
      });
      const grantSetSha256 = framedSha256(
        "spaces.v1/grant-expiry-grant-set/1",
        grantDigests);
      const leaseSetSha256 = framedSha256(
        "spaces.v1/grant-expiry-lease-set/1",
        leaseDigests);
      const expirySha256 = framedSha256(
        "spaces.v1/grant-expiry/1",
        [
          batch.batch_seq,
          batch.last_audit_seq,
          batch.cutoff_at,
          grantSetSha256,
          leaseSetSha256,
        ]);
      if (
        grants.length !== batch.grant_count ||
        cutoffs.length !== batch.lease_count ||
        !bytesEqual(grants[0]!.audit_seq, batch.batch_seq) ||
        !bytesEqual(grants.at(-1)!.audit_seq, batch.last_audit_seq) ||
        !bytesEqual(batch.grant_set_sha256, grantSetSha256) ||
        !bytesEqual(batch.lease_set_sha256, leaseSetSha256) ||
        !bytesEqual(batch.expiry_sha256, expirySha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Grant expiry batch digest is invalid");
      }
      for (const teardownRow of ctx.database.query(
        `SELECT execution_lease_uid
         FROM grant_expiry_generation_teardowns
         WHERE batch_seq = ? ORDER BY execution_lease_uid`).all(batch.batch_seq) as Array<{ execution_lease_uid: string }>) {
        const teardown = lgcFindGrantExpiryGenerationTeardown(ctx, 
          teardownRow.execution_lease_uid)!;
        const expectedRequest = framedSha256(
          "spaces.v1/grant-expiry-generation-teardown-request/1",
          [
            batch.batch_seq,
            Buffer.from(teardown.executionLeaseUid, "utf8"),
            encodeSequence(teardown.workerGeneration),
            expirySha256,
          ]);
        if (
          !bytesEqual(teardown.expirySha256, expirySha256) ||
          !bytesEqual(teardown.requestSha256, expectedRequest)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant expiry generation teardown binding is invalid");
        }
        if ("receiptSha256" in teardown) {
          const expectedReceipt = framedSha256(
            "spaces.v1/grant-expiry-generation-teardown-receipt/1",
            [
              batch.batch_seq,
              Buffer.from(teardown.executionLeaseUid, "utf8"),
              encodeSequence(teardown.workerGeneration),
              expirySha256,
              teardown.requestSha256,
              teardown.nativeProof,
              canonicalProtoBytes(TimestampSchema, teardown.observedAt),
              canonicalProtoBytes(TimestampSchema, teardown.confirmedAt),
            ]);
          if (!bytesEqual(teardown.receiptSha256, expectedReceipt)) {
            throw new DurableLedgerInvariantError(
              "stored Grant expiry teardown receipt is invalid");
          }
        }
      }
    }
    const terminalWithLiveAuthority = ctx.database.query(
      `SELECT 1
       FROM grants AS grant
       JOIN execution_lease_authorizing_grants AS dependency
         ON dependency.grant_uid = grant.grant_uid
       JOIN execution_leases AS lease
         ON lease.execution_lease_uid = dependency.execution_lease_uid
       WHERE grant.terminal_audit_seq IS NOT NULL
         AND lease.state IN (?, ?)
       LIMIT 1`).get(
      ExecutionLeaseState.ISSUED,
      ExecutionLeaseState.CONSUMED);
    if (terminalWithLiveAuthority !== null) {
      throw new DurableLedgerInvariantError(
        "terminal Grant retains live ExecutionLease authority");
    }
  }
