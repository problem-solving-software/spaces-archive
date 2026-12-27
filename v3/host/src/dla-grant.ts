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
  create,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Grant,
  SecurityProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  GrantAuditRecordSchema,
  GrantDecision,
  GrantScopeSchema,
  GrantSchema,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  bytesEqual,
  compareGrantOrderKey,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  grantScopeKindCode,
  normalizeSQLiteError,
  requireMessage,
  requireTypedUID,
  requireUID,
  sameTimestampColumns,
  sha256,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableGrantAuditSnapshotUnavailableError,
} from "./durable-space-ledger-errors.ts";
import {
  grantAskAnswerReplayInsideTransaction,
  grantAuditSequenceInsideTransaction,
  grantAuditQueryProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableGrantAskAnswerResult,
  DurableGrantEvaluatorAuthority,
  GrantAuditPageQuery,
  GrantExpiryGenerationTeardownReceipt,
  GrantGenerationTeardownReceipt,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  GrantExpiryGenerationTeardownRequest,
  GrantGenerationTeardownRequest,
  MAXIMUM_GRANT_PAGE_SIZE,
} from "./durable-space-ledger.ts";

import {
  GrantAuditPage,
  GrantPage,
  GrantPageQuery,
} from "./durable-space-ledger.ts";

export function ledgerGrantAuditEventMaxFrameBytes(
  _database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
): number | undefined {
    return grantAuditEventMaxFrameBytes;
  }

export function ledgerMaxGrantPageSize(
  _database: Database,
): number {
    return MAXIMUM_GRANT_PAGE_SIZE;
  }

export function ledgerGrantSecurityProfile(
  _database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
): SecurityProfile {
    const authority = grantEvaluatorAuthority;
    if (authority === undefined) {
      throw new DurableLedgerInvariantError(
        "Grant security profile authority is unavailable");
    }
    return clone(SecurityProfileSchema, authority.securityProfile);
  }

export function ledgerListPendingGrantGenerationTeardowns(
  database: Database,
): readonly GrantGenerationTeardownRequest[] {
    const rows = database.query(
      `SELECT execution_lease_uid, grant_uid, worker_generation,
              revocation_sha256, request_sha256
       FROM grant_generation_teardowns
       WHERE receipt_sha256 IS NULL
       ORDER BY execution_lease_uid`).all() as Array<{
      execution_lease_uid: string;
      grant_uid: string;
      worker_generation: SQLiteBlob;
      revocation_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
    }>;
    return rows.map((row) => ({
      grantUid: row.grant_uid,
      executionLeaseUid: row.execution_lease_uid,
      workerGeneration: decodeSequence(row.worker_generation),
      revocationSha256: Uint8Array.from(row.revocation_sha256),
      requestSha256: Uint8Array.from(row.request_sha256),
    }));
  }

export function ledgerFindGrantGenerationTeardown(
  database: Database,
  executionLeaseUid: string,
): GrantGenerationTeardownRequest | GrantGenerationTeardownReceipt |
    undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = database.query(
      `SELECT grant_uid, worker_generation, revocation_sha256,
              request_sha256, native_proof, observed_at,
              confirmed_at, receipt_sha256
       FROM grant_generation_teardowns
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      grant_uid: string;
      worker_generation: SQLiteBlob;
      revocation_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
      native_proof: SQLiteBlob | null;
      observed_at: SQLiteBlob | null;
      confirmed_at: SQLiteBlob | null;
      receipt_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    const request: GrantGenerationTeardownRequest = {
      grantUid: row.grant_uid,
      executionLeaseUid,
      workerGeneration: decodeSequence(row.worker_generation),
      revocationSha256: Uint8Array.from(row.revocation_sha256),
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
          "Grant generation teardown receipt is partial");
      }
      return request;
    }
    return {
      ...request,
      nativeProof: Uint8Array.from(row.native_proof),
      observedAt: decodeStoredCanonical(
        TimestampSchema,
        row.observed_at,
        "Grant generation teardown observed_at is invalid"),
      confirmedAt: decodeStoredCanonical(
        TimestampSchema,
        row.confirmed_at,
        "Grant generation teardown confirmed_at is invalid"),
      receiptSha256: Uint8Array.from(row.receipt_sha256),
    };
  }

export function ledgerListPendingGrantExpiryGenerationTeardowns(
  database: Database,
): readonly GrantExpiryGenerationTeardownRequest[] {
    const rows = database.query(
      `SELECT execution_lease_uid, batch_seq, worker_generation,
              expiry_sha256, request_sha256
       FROM grant_expiry_generation_teardowns
       WHERE receipt_sha256 IS NULL
       ORDER BY execution_lease_uid`).all() as Array<{
      execution_lease_uid: string;
      batch_seq: SQLiteBlob;
      worker_generation: SQLiteBlob;
      expiry_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
    }>;
    return rows.map((row) => ({
      batchSequence: decodeSequence(row.batch_seq),
      executionLeaseUid: row.execution_lease_uid,
      workerGeneration: decodeSequence(row.worker_generation),
      expirySha256: Uint8Array.from(row.expiry_sha256),
      requestSha256: Uint8Array.from(row.request_sha256),
    }));
  }

export function ledgerFindGrantExpiryGenerationTeardown(
  database: Database,
  executionLeaseUid: string,
): GrantExpiryGenerationTeardownRequest |
    GrantExpiryGenerationTeardownReceipt | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = database.query(
      `SELECT batch_seq, worker_generation, expiry_sha256,
              request_sha256, native_proof, observed_at,
              confirmed_at, receipt_sha256
       FROM grant_expiry_generation_teardowns
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      batch_seq: SQLiteBlob;
      worker_generation: SQLiteBlob;
      expiry_sha256: SQLiteBlob;
      request_sha256: SQLiteBlob;
      native_proof: SQLiteBlob | null;
      observed_at: SQLiteBlob | null;
      confirmed_at: SQLiteBlob | null;
      receipt_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    const request: GrantExpiryGenerationTeardownRequest = {
      batchSequence: decodeSequence(row.batch_seq),
      executionLeaseUid,
      workerGeneration: decodeSequence(row.worker_generation),
      expirySha256: Uint8Array.from(row.expiry_sha256),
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
          "Grant expiry generation teardown receipt is partial");
      }
      return request;
    }
    return {
      ...request,
      nativeProof: Uint8Array.from(row.native_proof),
      observedAt: decodeStoredCanonical(
        TimestampSchema,
        row.observed_at,
        "Grant expiry generation teardown observed_at is invalid"),
      confirmedAt: decodeStoredCanonical(
        TimestampSchema,
        row.confirmed_at,
        "Grant expiry generation teardown confirmed_at is invalid"),
      receiptSha256: Uint8Array.from(row.receipt_sha256),
    };
  }

export function ledgerListGrantAuditPage(
  database: Database,
  query: GrantAuditPageQuery,
): GrantAuditPage {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit <= 0 ||
      query.limit > MAXIMUM_GRANT_PAGE_SIZE
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit page limit is invalid");
    }
    const concreteKinds = new Set(
      Array.from({ length: 15 }, (_, index) => index + 1));
    if (
      query.kinds.length === 0 ||
      query.kinds.some((kind) => !concreteKinds.has(kind)) ||
      new Set(query.kinds).size !== query.kinds.length
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit kinds must be nonempty, valid, and duplicate-free");
    }
    if (query.principalUid !== undefined) {
      requireTypedUID(
        query.principalUid,
        "pri",
        "Grant audit principal_uid");
    }
    if (query.capability !== undefined) {
      requireUID(query.capability, "Grant audit capability");
    }
    if (query.occurredFromAt !== undefined) {
      timestampScalar(
        query.occurredFromAt,
        "Grant audit occurred_from_at");
    }
    if (query.occurredBeforeAt !== undefined) {
      timestampScalar(
        query.occurredBeforeAt,
        "Grant audit occurred_before_at");
    }
    if (
      query.occurredFromAt !== undefined &&
      query.occurredBeforeAt !== undefined &&
      compareTimestamps(
          query.occurredFromAt,
          query.occurredBeforeAt) >= 0
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit time interval is empty or reversed");
    }
    if (
      query.snapshotSequence !== undefined &&
      (
        query.snapshotSequence < 0n ||
        query.snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit snapshot sequence is invalid");
    }
    if (
      query.afterSequence !== undefined &&
      (
        query.afterSequence <= 0n ||
        query.afterSequence > MAX_ASSIGNABLE_SEQUENCE ||
        query.snapshotSequence === undefined ||
        query.afterSequence > query.snapshotSequence
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit continuation is invalid");
    }
    const transaction = database.transaction(() => {
      const currentSequence = grantAuditSequenceInsideTransaction(database);
      const snapshotSequence =
        query.snapshotSequence ?? currentSequence;
      if (snapshotSequence > currentSequence) {
        throw new DurableGrantAuditSnapshotUnavailableError();
      }
      const kindPlaceholders = query.kinds.map(() => "?").join(", ");
      const from = query.occurredFromAt;
      const before = query.occurredBeforeAt;
      const parameters: Array<string | number | SQLiteBlob> = [];
      let fromClause: string;
      const predicates: string[] = [];
      if (query.principalUid !== undefined) {
        fromClause =
          `grant_audit_query_principals AS subject
             INDEXED BY grant_audit_query_principal
           JOIN grant_audit_query_records AS projected USING (seq)`;
        predicates.push("subject.principal_uid = ?");
        parameters.push(query.principalUid);
        if (query.capability !== undefined) {
          predicates.push(
            `EXISTS (
               SELECT 1
               FROM grant_audit_query_capabilities AS capability
                 INDEXED BY grant_audit_query_capability
               WHERE capability.capability = ?
                 AND capability.seq = projected.seq
             )`);
          parameters.push(query.capability);
        }
      } else if (query.capability !== undefined) {
        fromClause =
          `grant_audit_query_capabilities AS subject
             INDEXED BY grant_audit_query_capability
           JOIN grant_audit_query_records AS projected USING (seq)`;
        predicates.push("subject.capability = ?");
        parameters.push(query.capability);
      } else if (from !== undefined || before !== undefined) {
        fromClause =
          `grant_audit_query_records AS projected
             INDEXED BY grant_audit_query_occurred`;
      } else if (query.kinds.length < 15) {
        fromClause =
          `grant_audit_query_records AS projected
             INDEXED BY grant_audit_query_kind`;
      } else {
        fromClause = "grant_audit_query_records AS projected";
      }
      predicates.push("projected.seq <= ?");
      parameters.push(encodeSequence(snapshotSequence));
      if (query.afterSequence !== undefined) {
        predicates.push("projected.seq > ?");
        parameters.push(encodeSequence(query.afterSequence));
      }
      predicates.push(`projected.kind IN (${kindPlaceholders})`);
      parameters.push(...query.kinds);
      if (from !== undefined) {
        predicates.push(
          `(projected.occurred_seconds > ? OR (
             projected.occurred_seconds = ? AND
             projected.occurred_nanos >= ?
           ))`);
        parameters.push(
          Number(from.seconds),
          Number(from.seconds),
          from.nanos);
      }
      if (before !== undefined) {
        predicates.push(
          `(projected.occurred_seconds < ? OR (
             projected.occurred_seconds = ? AND
             projected.occurred_nanos < ?
           ))`);
        parameters.push(
          Number(before.seconds),
          Number(before.seconds),
          before.nanos);
      }
      parameters.push(query.limit + 1);
      const rows = database.query(
        `SELECT record.seq, record.envelope, record.actor_principal_uid,
                record.envelope_sha256, projected.kind,
                projected.occurred_seconds, projected.occurred_nanos,
                projected.source_sha256
         FROM ${fromClause}
         JOIN grant_audit_records AS record USING (seq)
         WHERE ${predicates.join("\n           AND ")}
         ORDER BY projected.seq
         LIMIT ?`).all(...parameters) as Array<{
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
        actor_principal_uid: string | null;
        envelope_sha256: SQLiteBlob;
        kind: number;
        occurred_seconds: number;
        occurred_nanos: number;
        source_sha256: SQLiteBlob;
      }>;
      const validated = rows.map((row) => {
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Grant audit query envelope is invalid");
        const projection = grantAuditQueryProjectionInsideTransaction(database, 
          envelope,
          row.actor_principal_uid ?? undefined);
        if (
          !bytesEqual(row.envelope_sha256, sha256(row.envelope)) ||
          projection.kind !== row.kind ||
          projection.occurredSeconds !== row.occurred_seconds ||
          projection.occurredNanos !== row.occurred_nanos ||
          !bytesEqual(projection.sourceSha256, row.source_sha256) ||
          (
            query.principalUid !== undefined &&
            !projection.principalUids.includes(query.principalUid)
          ) ||
          (
            query.capability !== undefined &&
            !projection.capabilities.includes(query.capability)
          )
        ) {
          throw new DurableLedgerInvariantError(
            "Grant audit query projection is invalid");
        }
        return {
          sequence: envelope.seq,
          record: clone(GrantAuditRecordSchema, projection.record),
        };
      });
      const selected = validated.slice(0, query.limit);
      return {
        records: selected.map(({ record }) => record),
        snapshotSequence,
        ...(validated.length > selected.length && selected.length > 0
          ? { nextSequence: selected.at(-1)!.sequence }
          : {}),
      };
    });
    return transaction.deferred();
  }

export function ledgerReplayGrantAskAnswerIdempotent(
  database: Database,
  request: AnswerAskRequest,
  principalUid: string,
): DurableGrantAskAnswerResult | undefined {
    requireTypedUID(request.askUid, "ask", "ask_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    const requestSha256 = sha256(
      canonicalProtoBytes(AnswerAskRequestSchema, request));
    try {
      return grantAskAnswerReplayInsideTransaction(database, 
        request,
        principalUid,
        requestSha256);
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFindGrantAuthorizationScope(
  database: Database,
  grantUid: string,
): { readonly hostWide: true } | { readonly spaceUid: string } | undefined {
    requireTypedUID(grantUid, "grt", "grant_uid");
    const row = database.query(
      "SELECT scope_kind, scope_key FROM grants WHERE grant_uid = ?").get(grantUid) as {
      scope_kind: number;
      scope_key: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    if (row.scope_kind !== 2) return { hostWide: true };
    try {
      const scope = decodeStoredCanonical(
        GrantScopeSchema,
        row.scope_key,
        "stored Grant authorization scope is invalid");
      if (
        scope.scope.case !== "spaceUid" ||
        !bytesEqual(
          row.scope_key,
          canonicalProtoBytes(GrantScopeSchema, scope))
      ) {
        return { hostWide: true };
      }
      requireTypedUID(
        scope.scope.value,
        "spc",
        "stored Grant authorization Space scope");
      return { spaceUid: scope.scope.value };
    } catch {
      // Corrupt scope metadata must not become an unauthorized exact-read
      // oracle. Host-wide authorization is the deny-safe fallback; a caller
      // that passes it will still encounter full projection validation.
      return { hostWide: true };
    }
  }

export function ledgerFindGrant(
  database: Database,
  grantUid: string,
): Grant | undefined {
    requireTypedUID(grantUid, "grt", "grant_uid");
    const transaction = database.transaction(() => {
      const row = database.query(
        `SELECT grant.message, grant.message_sha256,
                grant.created_audit_seq, grant.capability,
                grant.principal_uid, grant.participant_uid,
                grant.decision, grant.level,
                grant.expires_seconds, grant.expires_nanos,
                grant.revoked, grant.terminal_audit_seq,
                grant.terminal_kind, grant.natural_participant_uid,
                grant.scope_kind, grant.scope_key,
                grant.current_audit_seq,
                version.valid_from_audit_seq,
                version.message AS version_message,
                version.message_sha256 AS version_message_sha256
         FROM grants AS grant
         JOIN grant_versions AS version
           ON version.grant_uid = grant.grant_uid
          AND version.valid_to_audit_seq IS NULL
         WHERE grant.grant_uid = ?`).get(grantUid) as {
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
        natural_participant_uid: string;
        scope_kind: number;
        scope_key: SQLiteBlob;
        current_audit_seq: SQLiteBlob;
        valid_from_audit_seq: SQLiteBlob;
        version_message: SQLiteBlob;
        version_message_sha256: SQLiteBlob;
      } | null;
      if (row === null) return undefined;
      const grant = decodeStoredCanonical(
        GrantSchema,
        row.message,
        "stored current Grant is invalid");
      const scope = requireMessage(grant.scope, "stored current Grant.scope");
      const terminalShapeValid = row.terminal_audit_seq === null
        ? row.terminal_kind === null && grant.revokedAt === undefined
        : row.terminal_kind === 1
        ? grant.revokedAt !== undefined &&
          bytesEqual(row.terminal_audit_seq, row.current_audit_seq)
        : row.terminal_kind === 2 &&
          grant.revokedAt === undefined &&
          bytesEqual(row.terminal_audit_seq, row.current_audit_seq);
      if (
        grant.grantUid !== grantUid ||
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
        row.natural_participant_uid !== (grant.participantUid ?? "") ||
        row.scope_kind !== grantScopeKindCode(scope) ||
        !bytesEqual(
          row.scope_key,
          canonicalProtoBytes(GrantScopeSchema, scope)) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        !bytesEqual(row.message, row.version_message) ||
        !bytesEqual(
          row.message_sha256,
          row.version_message_sha256) ||
        !bytesEqual(row.current_audit_seq, row.valid_from_audit_seq) ||
        decodeSequence(row.created_audit_seq) <= 0n ||
        !terminalShapeValid
      ) {
        throw new DurableLedgerInvariantError(
          "current Grant projection is invalid");
      }
      return clone(GrantSchema, grant);
    });
    return transaction.deferred();
  }

export function ledgerListGrantPage(
  database: Database,
  query: GrantPageQuery,
): GrantPage {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit <= 0 ||
      query.limit > MAXIMUM_GRANT_PAGE_SIZE
    ) {
      throw new DurableLedgerInvariantError("Grant page limit is invalid");
    }
    const concreteDecisions = new Set([
      GrantDecision.ALLOW,
      GrantDecision.PROMPT,
      GrantDecision.DENY,
    ]);
    if (
      query.decisions.length === 0 ||
      query.decisions.some((decision) => !concreteDecisions.has(decision)) ||
      new Set(query.decisions).size !== query.decisions.length
    ) {
      throw new DurableLedgerInvariantError(
        "Grant page decisions must be nonempty, valid, and duplicate-free");
    }
    if (query.principalUid !== undefined) {
      requireTypedUID(query.principalUid, "pri", "principal_uid");
    }
    if (query.participantUid !== undefined) {
      requireTypedUID(query.participantUid, "prt", "participant_uid");
    }
    if (query.capability !== undefined) {
      requireUID(query.capability, "capability");
    }
    if (query.spaceUid !== undefined) {
      requireTypedUID(query.spaceUid, "spc", "space_uid");
    }
    if (query.after !== undefined) {
      requireTypedUID(
        query.after.grantUid,
        "grt",
        "Grant page continuation uid");
      if (
        query.after.createdAuditSequence <= 0n ||
        query.after.createdAuditSequence > MAX_ASSIGNABLE_SEQUENCE ||
        query.snapshotSequence === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Grant page continuation is invalid");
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
        "Grant page snapshot sequence is invalid");
    }
    const transaction = database.transaction(() => {
      const currentSequence = grantAuditSequenceInsideTransaction(database);
      const sequence = query.snapshotSequence ?? currentSequence;
      if (sequence > currentSequence) {
        throw new DurableLedgerInvariantError(
          "Grant page snapshot is newer than the Grant audit");
      }
      const encodedSequence = encodeSequence(sequence);
      const decisionPlaceholders = query.decisions.map(() => "?").join(", ");
      const afterSequence = query.after === undefined
        ? null
        : encodeSequence(query.after.createdAuditSequence);
      const spaceScopeKey = query.spaceUid === undefined
        ? null
        : canonicalProtoBytes(
          GrantScopeSchema,
          create(GrantScopeSchema, {
            scope: { case: "spaceUid", value: query.spaceUid },
          }));
      const rows = database.query(
        `SELECT version.grant_uid, version.message,
                version.message_sha256, grant.created_audit_seq,
                grant.capability, grant.principal_uid,
                grant.participant_uid, grant.decision,
                grant.scope_kind, grant.scope_key,
                grant.terminal_audit_seq, grant.terminal_kind
         FROM grants AS grant
         JOIN grant_versions AS version
           ON version.grant_uid = grant.grant_uid
         WHERE version.valid_from_audit_seq <= ?
           AND (
             version.valid_to_audit_seq IS NULL OR
             version.valid_to_audit_seq > ?
           )
           AND grant.decision IN (${decisionPlaceholders})
           AND (? IS NULL OR grant.principal_uid = ?)
           AND (? IS NULL OR grant.participant_uid = ?)
           AND (? IS NULL OR grant.capability = ?)
           AND (
             ? IS NULL OR
             (grant.scope_kind = 2 AND grant.scope_key = ?)
           )
           AND (
             ? = 1 OR
             grant.terminal_kind IS NULL OR
             grant.terminal_kind != 1 OR
             grant.terminal_audit_seq > ?
           )
           AND (
             ? IS NULL OR
             grant.created_audit_seq > ? OR
             (
               grant.created_audit_seq = ? AND
               version.grant_uid > ?
             )
           )
         ORDER BY grant.created_audit_seq,
                  version.grant_uid COLLATE BINARY
         LIMIT ?`).all(
        encodedSequence,
        encodedSequence,
        ...query.decisions,
        query.principalUid ?? null,
        query.principalUid ?? null,
        query.participantUid ?? null,
        query.participantUid ?? null,
        query.capability ?? null,
        query.capability ?? null,
        spaceScopeKey,
        spaceScopeKey,
        query.includeRevoked ? 1 : 0,
        encodedSequence,
        afterSequence,
        afterSequence,
        afterSequence,
        query.after?.grantUid ?? null,
        query.limit + 1) as Array<{
        grant_uid: string;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        created_audit_seq: SQLiteBlob;
        capability: string;
        principal_uid: string;
        participant_uid: string | null;
        decision: number;
        scope_kind: number;
        scope_key: SQLiteBlob;
        terminal_audit_seq: SQLiteBlob | null;
        terminal_kind: number | null;
      }>;
      const decisions = new Set(query.decisions);
      const matching = rows.map((row) => {
        const grant = decodeStoredCanonical(
          GrantSchema,
          row.message,
          "stored Grant page revision is invalid");
        const scope = requireMessage(
          grant.scope,
          "stored Grant page revision scope");
        const createdAuditSequence = decodeSequence(row.created_audit_seq);
        const revokedAtSnapshot = row.terminal_kind === 1 &&
          row.terminal_audit_seq !== null &&
          decodeSequence(row.terminal_audit_seq) <= sequence;
        const order = {
          createdAuditSequence,
          grantUid: grant.grantUid,
        };
        if (
          grant.grantUid !== row.grant_uid ||
          grant.capability !== row.capability ||
          grant.principalUid !== row.principal_uid ||
          (grant.participantUid ?? null) !== row.participant_uid ||
          grant.decision !== row.decision ||
          row.scope_kind !== grantScopeKindCode(scope) ||
          !bytesEqual(
            row.scope_key,
            canonicalProtoBytes(GrantScopeSchema, scope)) ||
          !decisions.has(grant.decision) ||
          revokedAtSnapshot !== (grant.revokedAt !== undefined) ||
          (!query.includeRevoked && grant.revokedAt !== undefined) ||
          !bytesEqual(row.message_sha256, sha256(row.message)) ||
          (
            query.after !== undefined &&
            compareGrantOrderKey(order, query.after) <= 0
          )
        ) {
          throw new DurableLedgerInvariantError(
            "Grant page projection is invalid");
        }
        return { grant, order };
      });
      const page = matching.slice(0, query.limit);
      const grants = page.map(({ grant }) => clone(GrantSchema, grant));
      const orders = page.map(({ order }) => order);
      const last = page.at(-1);
      return {
        grants,
        orders,
        snapshotSequence: sequence,
        ...(matching.length > grants.length && last !== undefined
          ? { next: last.order }
          : {}),
      };
    });
    return transaction.deferred();
  }

export { ledgerReplayCreateGrantEnforcement } from "./durable-grant-creation-replay.ts";
