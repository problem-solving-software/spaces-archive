import type { Database } from "bun:sqlite";
import { create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { GrantSchema, GrantAuditEventSchema, GrantExpiredSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ExecutionLeaseSchema, ExecutionLeaseState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { RevokeExecutionLeaseRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  bytesEqual, compareTimestamps, decodeStoredCanonical, encodeSequence, framedSha256,
  sha256, timestamp, validateAgentTurnLeaseShape,
} from "./durable-space-ledger-support.ts";
import { isPreconsumeBudgetReplacement } from "./dlv-budget-group2.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import type { SQLiteBlob } from "./durable-ledger-types.ts";
import type {
  DurableSpaceLedgerRepository, DurableGrantExpiryResult, ExecutionLeaseInterruptionResult,
  RecoverySuccessorCancellationResult, GrantExpiryGenerationTeardownRequest,
} from "./durable-space-ledger.ts";
import type { RecoverySuccessorCancellationRequestFields } from "./recovery-successor-cleanup-proof.ts";

export type DeferredGrantExpiryCommit = {
  readonly spaceUid: string;
  readonly envelope: EventEnvelope;
  readonly attentionSequence?: bigint;
};

export interface GrantExpiryMaterializationContext extends Pick<DurableSpaceLedgerRepository,
  "findExecutionLeaseWorkerGeneration" | "findRecoverySuccessorCleanupProof" | "beginAgentTurnExecutionLeaseInterruption"> {
  readonly database: Database;
  readonly grantAuditEventMaxFrameBytes: number | undefined;
  cancelRecoverySuccessorWithProofInsideTransaction(
    request: RecoverySuccessorCancellationRequestFields, at: Date,
  ): RecoverySuccessorCancellationResult;
}

/** Caller owns the immediate transaction and publishes deferred commits only after success. */
export function materializeExpiredGrantAuthorityInsideTransaction(
  ctx: GrantExpiryMaterializationContext,
  hostUid: string,
  forceAt: MessageShape<typeof TimestampSchema>,
  at: Date,
  deferredCommits: Array<{
    readonly spaceUid: string;
    readonly envelope: EventEnvelope;
    readonly attentionSequence?: bigint;
  }>): DurableGrantExpiryResult {
  const cutoffAt = timestamp(at);
  const dueRows = ctx.database.query(
    `SELECT grant_uid, message, message_sha256,
            expires_seconds, expires_nanos
     FROM grants
     WHERE terminal_audit_seq IS NULL
       AND expires_seconds IS NOT NULL
       AND (
         expires_seconds < ? OR
         (expires_seconds = ? AND expires_nanos <= ?)
       )
     ORDER BY expires_seconds, expires_nanos, grant_uid COLLATE BINARY`).all(
    Number(cutoffAt.seconds),
    Number(cutoffAt.seconds),
    cutoffAt.nanos) as Array<{
    grant_uid: string;
    message: SQLiteBlob;
    message_sha256: SQLiteBlob;
    expires_seconds: number;
    expires_nanos: number;
  }>;
  if (dueRows.length === 0) {
    return {
      grantAuditEnvelopes: [],
      expiredGrantUids: [],
      leaseCutoffs: [],
      recoverySuccessorCutoffs: [],
      pendingGenerationTeardowns: [],
    };
  }
  const due = dueRows.map((row) => {
    const grant = decodeStoredCanonical(
      GrantSchema,
      row.message,
      "stored due Grant is invalid");
    if (
      grant.grantUid !== row.grant_uid ||
      grant.revokedAt !== undefined ||
      grant.expiresAt === undefined ||
      Number(grant.expiresAt.seconds) !== row.expires_seconds ||
      grant.expiresAt.nanos !== row.expires_nanos ||
      compareTimestamps(grant.expiresAt, cutoffAt) > 0 ||
      !bytesEqual(row.message_sha256, sha256(row.message))
    ) {
      throw new DurableLedgerInvariantError(
        "due Grant expiry projection is invalid");
    }
    return { grant, row };
  });
  const grantOrdinal = new Map(
    due.map(({ grant }, ordinal) => [grant.grantUid, ordinal]));
  const dependencyRows = ctx.database.query(
    `SELECT lease.execution_lease_uid, lease.state, lease.message,
            dependency.grant_uid
     FROM execution_lease_authorizing_grants AS dependency
     JOIN execution_leases AS lease
       ON lease.execution_lease_uid = dependency.execution_lease_uid
     WHERE lease.state IN (?, ?)
     ORDER BY lease.execution_lease_uid, dependency.ordinal`).all(
    ExecutionLeaseState.ISSUED,
    ExecutionLeaseState.CONSUMED) as Array<{
    execution_lease_uid: string;
    state: number;
    message: SQLiteBlob;
    grant_uid: string;
  }>;
  const grouped = new Map<string, {
    readonly state: ExecutionLeaseState.ISSUED |
      ExecutionLeaseState.CONSUMED;
    readonly message: SQLiteBlob;
    readonly causeOrdinals: number[];
  }>();
  for (const row of dependencyRows) {
    const ordinal = grantOrdinal.get(row.grant_uid);
    if (ordinal === undefined) continue;
    const existing = grouped.get(row.execution_lease_uid);
    if (existing === undefined) {
      grouped.set(row.execution_lease_uid, {
        state: row.state as ExecutionLeaseState.ISSUED |
          ExecutionLeaseState.CONSUMED,
        message: row.message,
        causeOrdinals: [ordinal],
      });
    } else {
      if (
        existing.state !== row.state ||
        !bytesEqual(existing.message, row.message)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant expiry dependency projection is inconsistent");
      }
      existing.causeOrdinals.push(ordinal);
    }
  }
  const prepared = [...grouped.entries()].map(
    ([executionLeaseUid, dependency]) => {
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        dependency.message,
        "Grant expiry dependent ExecutionLease is invalid");
      validateAgentTurnLeaseShape(lease);
      const causeOrdinals = [...dependency.causeOrdinals].sort(
        (left, right) => left - right);
      if (
        lease.executionLeaseUid !== executionLeaseUid ||
        causeOrdinals.some((ordinal) =>
          !lease.authorizingGrantUids.includes(
            due[ordinal]!.grant.grantUid)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Grant expiry dependency projection is invalid");
      }
      const workerGeneration = ctx.findExecutionLeaseWorkerGeneration(
        executionLeaseUid);
      const recovery =
        dependency.state === ExecutionLeaseState.ISSUED &&
        lease.predecessorExecutionLeaseUid !== undefined &&
        !isPreconsumeBudgetReplacement(ctx.database, lease);
      const recoveryProof = recovery
        ? ctx.findRecoverySuccessorCleanupProof(executionLeaseUid)
        : undefined;
      if (recovery && recoveryProof === undefined) {
        throw new DurableLedgerInvariantError(
          "Grant expiry recovery successor cutoff lacks cleanup proof");
      }
      if (
        dependency.state === ExecutionLeaseState.CONSUMED &&
        workerGeneration === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Grant expiry consumed lease cutoff lacks Worker generation");
      }
      return {
        lease,
        priorState: dependency.state,
        causeOrdinals,
        workerGeneration,
        recoveryProof,
      };
    });

  const grantAuditEnvelopes: EventEnvelope[] = [];
  const grantWitnesses: Array<{
    readonly grantUid: string;
    readonly auditSeq: Uint8Array;
    readonly terminalGrantSha256: Uint8Array;
    readonly rowSha256: Uint8Array;
  }> = [];
  for (const { grant, row } of due) {
    const envelope = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes,
      hostUid,
      create(GrantAuditEventSchema, {
        kind: {
          case: "grantExpired",
          value: create(GrantExpiredSchema, { grant }),
        },
      }),
      undefined,
      undefined,
      at);
    const auditSeq = encodeSequence(envelope.seq);
    const closed = ctx.database.query(
      `UPDATE grant_versions SET valid_to_audit_seq = ?
       WHERE grant_uid = ? AND valid_to_audit_seq IS NULL`).run(auditSeq, grant.grantUid);
    if (closed.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "Grant expiry version close CAS lost");
    }
    ctx.database.query(
      `INSERT INTO grant_versions(
         grant_uid, valid_from_audit_seq, valid_to_audit_seq,
         message, message_sha256
       ) VALUES (?, ?, NULL, ?, ?)`).run(
      grant.grantUid,
      auditSeq,
      row.message,
      row.message_sha256);
    const terminalized = ctx.database.query(
      `UPDATE grants
       SET terminal_audit_seq = ?, terminal_kind = 2,
           current_audit_seq = ?
       WHERE grant_uid = ? AND terminal_audit_seq IS NULL`).run(auditSeq, auditSeq, grant.grantUid);
    if (terminalized.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "Grant expiry terminal CAS lost");
    }
    const terminalGrantSha256 = Uint8Array.from(row.message_sha256);
    grantAuditEnvelopes.push(envelope);
    grantWitnesses.push({
      grantUid: grant.grantUid,
      auditSeq,
      terminalGrantSha256,
      rowSha256: framedSha256(
        "spaces.v1/grant-expiry-grant/1",
        [
          Buffer.from(grant.grantUid, "utf8"),
          auditSeq,
          terminalGrantSha256,
        ]),
    });
  }
  const batchSequence = grantAuditEnvelopes[0]!.seq;
  const batchSeq = encodeSequence(batchSequence);
  const lastAuditSeq = encodeSequence(grantAuditEnvelopes.at(-1)!.seq);
  const leaseCutoffs: ExecutionLeaseInterruptionResult[] = [];
  const recoverySuccessorCutoffs: RecoverySuccessorCancellationResult[] =
    [];
  const leaseWitnesses: Array<{
    readonly executionLeaseUid: string;
    readonly priorState: ExecutionLeaseState.ISSUED |
      ExecutionLeaseState.CONSUMED;
    readonly causeOrdinals: readonly number[];
    readonly causeSetSha256: Uint8Array;
    readonly workerGeneration?: bigint;
    readonly interruptionSha256?: Uint8Array;
    readonly recoveryCancellationRequestSha256?: Uint8Array;
    readonly recoveryCleanupProofSha256?: Uint8Array;
    readonly rowSha256: Uint8Array;
  }> = [];
  for (const dependent of prepared) {
    let interruptionSha256: Uint8Array | undefined;
    let recoveryCancellationRequestSha256: Uint8Array | undefined;
    let recoveryCleanupProofSha256: Uint8Array | undefined;
    if (dependent.recoveryProof !== undefined) {
      const recovery =
        ctx.cancelRecoverySuccessorWithProofInsideTransaction(
          {
            successorExecutionLeaseUid:
              dependent.lease.executionLeaseUid,
            cleanupProofSha256: dependent.recoveryProof.proofSha256,
            systemAttributed: true,
            state: ExecutionLeaseState.EXPIRED,
            reasonRef: "lease_expired",
            idempotencyKey:
              `grant-expiry:${batchSequence}:${
                dependent.lease.executionLeaseUid
              }`,
          },
          at);
      if (recovery.envelope !== undefined) {
        deferredCommits.push({
          spaceUid: recovery.agentSession.spaceUid,
          envelope: recovery.envelope,
          ...(recovery.attentionSequence === undefined
            ? {}
            : { attentionSequence: recovery.attentionSequence }),
        });
      }
      recoverySuccessorCutoffs.push(recovery);
      recoveryCancellationRequestSha256 =
        recovery.cancellationRequestSha256;
      recoveryCleanupProofSha256 = recovery.cleanupProofSha256;
    } else {
      const cutoff = ctx.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: dependent.lease.executionLeaseUid,
          reasonRef: "lease_expired",
        }),
        ExecutionLeaseState.EXPIRED,
        dependent.workerGeneration,
        dependent.priorState === ExecutionLeaseState.CONSUMED
          ? forceAt
          : undefined,
        at,
        { deferPublish: true });
      if (cutoff.deferredCommit !== undefined) {
        deferredCommits.push(cutoff.deferredCommit);
      }
      leaseCutoffs.push(cutoff);
      interruptionSha256 = cutoff.interruptionSha256;
    }
    const causeSetSha256 = framedSha256(
      "spaces.v1/grant-expiry-lease-causes/1",
      dependent.causeOrdinals.map((ordinal) =>
        Buffer.from(due[ordinal]!.grant.grantUid, "utf8")
      ));
    const recovery =
      recoveryCancellationRequestSha256 !== undefined;
    const rowSha256 = framedSha256(
      recovery
        ? "spaces.v1/grant-expiry-lease-cutoff/2"
        : "spaces.v1/grant-expiry-lease-cutoff/1",
      [
        batchSeq,
        Buffer.from(dependent.lease.executionLeaseUid, "utf8"),
        Buffer.from(
          `${dependent.priorState}\0${ExecutionLeaseState.EXPIRED}\0lease_expired`,
          "utf8"),
        dependent.workerGeneration === undefined
          ? new Uint8Array()
          : encodeSequence(dependent.workerGeneration),
        interruptionSha256 ?? new Uint8Array(),
        causeSetSha256,
        ...(recovery
          ? [
            recoveryCancellationRequestSha256!,
            recoveryCleanupProofSha256!,
          ]
          : []),
      ]);
    leaseWitnesses.push({
      executionLeaseUid: dependent.lease.executionLeaseUid,
      priorState: dependent.priorState,
      causeOrdinals: dependent.causeOrdinals,
      causeSetSha256,
      ...(dependent.workerGeneration === undefined
        ? {}
        : { workerGeneration: dependent.workerGeneration }),
      ...(interruptionSha256 === undefined
        ? {}
        : { interruptionSha256 }),
      ...(recoveryCancellationRequestSha256 === undefined
        ? {}
        : {
          recoveryCancellationRequestSha256,
          recoveryCleanupProofSha256: recoveryCleanupProofSha256!,
        }),
      rowSha256,
    });
  }
  const grantSetSha256 = framedSha256(
    "spaces.v1/grant-expiry-grant-set/1",
    grantWitnesses.map((witness) => witness.rowSha256));
  const leaseSetSha256 = framedSha256(
    "spaces.v1/grant-expiry-lease-set/1",
    leaseWitnesses.map((witness) => witness.rowSha256));
  const cutoffBytes = canonicalProtoBytes(TimestampSchema, cutoffAt);
  const expirySha256 = framedSha256(
    "spaces.v1/grant-expiry/1",
    [
      batchSeq,
      lastAuditSeq,
      cutoffBytes,
      grantSetSha256,
      leaseSetSha256,
    ]);
  ctx.database.query(
    `INSERT INTO grant_expiry_batches(
       batch_seq, last_audit_seq, cutoff_at,
       grant_count, grant_set_sha256,
       lease_count, lease_set_sha256, expiry_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    batchSeq,
    lastAuditSeq,
    cutoffBytes,
    grantWitnesses.length,
    grantSetSha256,
    leaseWitnesses.length,
    leaseSetSha256,
    expirySha256);
  grantWitnesses.forEach((witness, ordinal) => {
    ctx.database.query(
      `INSERT INTO grant_expiry_batch_grants(
         batch_seq, ordinal, grant_uid, audit_seq,
         terminal_grant_sha256, row_sha256
       ) VALUES (?, ?, ?, ?, ?, ?)`).run(
      batchSeq,
      ordinal,
      witness.grantUid,
      witness.auditSeq,
      witness.terminalGrantSha256,
      witness.rowSha256);
  });
  const pendingGenerationTeardowns:
    GrantExpiryGenerationTeardownRequest[] = [];
  leaseWitnesses.forEach((witness, ordinal) => {
    ctx.database.query(
      `INSERT INTO grant_expiry_lease_cutoffs(
         batch_seq, ordinal, execution_lease_uid,
         prior_state, terminal_state, reason_ref,
         worker_generation, interruption_sha256,
         recovery_cancellation_request_sha256,
         recovery_cleanup_proof_sha256,
         cause_set_sha256, row_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      batchSeq,
      ordinal,
      witness.executionLeaseUid,
      witness.priorState,
      ExecutionLeaseState.EXPIRED,
      "lease_expired",
      witness.workerGeneration === undefined
        ? null
        : encodeSequence(witness.workerGeneration),
      witness.interruptionSha256 ?? null,
      witness.recoveryCancellationRequestSha256 ?? null,
      witness.recoveryCleanupProofSha256 ?? null,
      witness.causeSetSha256,
      witness.rowSha256);
    witness.causeOrdinals.forEach((grantOrdinal, causeOrdinal) => {
      ctx.database.query(
        `INSERT INTO grant_expiry_lease_causes(
           batch_seq, lease_ordinal, cause_ordinal, grant_ordinal
         ) VALUES (?, ?, ?, ?)`).run(batchSeq, ordinal, causeOrdinal, grantOrdinal);
    });
    if (
      witness.priorState !== ExecutionLeaseState.ISSUED ||
      witness.workerGeneration === undefined ||
      witness.recoveryCancellationRequestSha256 !== undefined
    ) {
      return;
    }
    const requestSha256 = framedSha256(
      "spaces.v1/grant-expiry-generation-teardown-request/1",
      [
        batchSeq,
        Buffer.from(witness.executionLeaseUid, "utf8"),
        encodeSequence(witness.workerGeneration),
        expirySha256,
      ]);
    ctx.database.query(
      `INSERT INTO grant_expiry_generation_teardowns(
         execution_lease_uid, batch_seq, lease_ordinal,
         worker_generation, expiry_sha256, request_sha256,
         native_proof, observed_at, confirmed_at, receipt_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`).run(
      witness.executionLeaseUid,
      batchSeq,
      ordinal,
      encodeSequence(witness.workerGeneration),
      expirySha256,
      requestSha256);
    pendingGenerationTeardowns.push({
      batchSequence,
      executionLeaseUid: witness.executionLeaseUid,
      workerGeneration: witness.workerGeneration,
      requestSha256,
      expirySha256,
    });
  });
  return {
    grantAuditEnvelopes,
    expiredGrantUids: due.map(({ grant }) => grant.grantUid),
    leaseCutoffs,
    recoverySuccessorCutoffs,
    pendingGenerationTeardowns,
  };
}
