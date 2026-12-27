/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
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
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GrantAuditEventSchema,
  GrantCreatedSchema,
  GrantUpdatedSchema,
  GrantScopeSchema,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  bytesEqual,
  canonicalSql,
  decodeStoredCanonical,
  encodeSequence,
  grantScopeKind,
  grantScopeKindCode,
  requireMessage,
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
  grantAuditQueryProjectionInsideTransaction,
  requireExecutionLeaseGrantProjectionInsideTransaction,
  validateResolvedGrantPromptsInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  requireGrantAuditQueryRecordFrameCapacity,
} from "./durable-space-ledger-board.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableGrantPromptPolicy,
  DurableWorkActor,
} from "./durable-space-ledger.ts";

import {
  DurableGrantEvaluatorAuthority,
} from "./durable-space-ledger.ts";
import {
  requirePrincipalAuthorizationAtHeadInsideTransaction,
} from "./dlo-misc.ts";
import {
  validateAdditionalWorkStartPromptEpochsInsideTransaction,
  validatePendingWorkStartPromptsInsideTransaction,
} from "./dlo-work.ts";
import {
  appendGrantAuditInsideTransaction,
} from "./dlo-grant-group1.ts";

export function validateExecutionLeaseGrantProjectionInsideTransaction(
  database: Database): void {
  const expectedUpdate = canonicalSql(
    `CREATE TRIGGER execution_lease_authorizing_grants_update
     BEFORE UPDATE ON execution_lease_authorizing_grants BEGIN
       SELECT RAISE(ABORT, 'ExecutionLease authorizing Grant is immutable');
     END`);
  const expectedDelete = canonicalSql(
    `CREATE TRIGGER execution_lease_authorizing_grants_delete
     BEFORE DELETE ON execution_lease_authorizing_grants BEGIN
       SELECT RAISE(ABORT, 'ExecutionLease authorizing Grant is append-only');
     END`);
  const expectedLookup = canonicalSql(
    `CREATE INDEX execution_lease_authorizing_grants_lookup
     ON execution_lease_authorizing_grants(
       grant_uid, execution_lease_uid
     )`);
  const objects = database.query(
    `SELECT type, name, sql
     FROM sqlite_master
     WHERE name IN (
       'execution_lease_authorizing_grants_update',
       'execution_lease_authorizing_grants_delete',
       'execution_lease_authorizing_grants_lookup'
     )
     ORDER BY name`).all() as Array<{
    type: string;
    name: string;
    sql: string | null;
  }>;
  const byName = new Map(objects.map((object) => [object.name, object]));
  if (
    byName.get("execution_lease_authorizing_grants_update")?.type !==
      "trigger" ||
    canonicalSql(
        byName.get("execution_lease_authorizing_grants_update")?.sql ?? "") !== expectedUpdate ||
    byName.get("execution_lease_authorizing_grants_delete")?.type !==
      "trigger" ||
    canonicalSql(
        byName.get("execution_lease_authorizing_grants_delete")?.sql ?? "") !== expectedDelete ||
    byName.get("execution_lease_authorizing_grants_lookup")?.type !==
      "index" ||
    canonicalSql(
        byName.get("execution_lease_authorizing_grants_lookup")?.sql ?? "") !== expectedLookup
  ) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease authorizing Grant projection schema is invalid");
  }

  const leases = database.query(
    `SELECT execution_lease_uid, message
     FROM execution_leases
     ORDER BY execution_lease_uid`).all() as Array<{
    execution_lease_uid: string;
    message: SQLiteBlob;
  }>;
  for (const row of leases) {
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      row.message,
      "stored ExecutionLease is invalid during authorizing Grant audit");
    if (
      lease.executionLeaseUid !== row.execution_lease_uid
    ) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease authorizing Grant projection differs from its token");
    }
    requireExecutionLeaseGrantProjectionInsideTransaction(database, lease);
  }
}

export function upsertGrantInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  input: {
  readonly normalized: CreateGrantRequest;
  readonly candidateGrantUid: string;
  readonly actor: DurableWorkActor;
  readonly at: Date;
  readonly head: PrincipalAuthorizationHead;
  readonly authority: DurableGrantEvaluatorAuthority;
}): {
  readonly grant: Grant;
  readonly created: boolean;
  readonly auditEnvelope: EventEnvelope;
} {
  const scope = requireMessage(
    input.normalized.scope,
    "normalized CreateGrant scope");
  const declaration = input.authority.capabilityRegistry.find((entry) =>
    entry.capability === input.normalized.capability
  );
  const scopeKind = grantScopeKind(scope);
  if (
    declaration === undefined ||
    !declaration.grantable ||
    !declaration.levels.includes(input.normalized.level) ||
    !declaration.scopeKinds.includes(scopeKind)
  ) {
    throw new DurableLedgerInvariantError(
      "CreateGrant capability, level, or scope is not grantable");
  }
  if (
    input.authority.securityProfile.hardBlockedCapabilities.includes(
      input.normalized.capability)
  ) {
    throw new DurableLedgerInvariantError(
      "CreateGrant capability is hard-blocked");
  }
  const grantee =
    requirePrincipalAuthorizationAtHeadInsideTransaction(database, 
      input.normalized.principalUid,
      input.head).principal;
  if (grantee.disabledAt !== undefined) {
    throw new DurableLedgerInvariantError(
      "CreateGrant grantee Principal is disabled");
  }
  if (input.normalized.participantUid !== undefined) {
    const participant = readRequired(database, 
      "participants",
      "participant_uid",
      input.normalized.participantUid,
      ParticipantSchema);
    if (
      participant.deactivatedAt !== undefined ||
      participant.principalUid !== input.normalized.principalUid
    ) {
      throw new DurableLedgerInvariantError(
        "CreateGrant participant is inactive or belongs to another Principal");
    }
    if (
      scope.scope.case === "spaceUid" &&
      database.query(
        `SELECT 1 FROM space_participants
         WHERE space_uid = ? AND participant_uid = ?`).get(
        scope.scope.value,
        input.normalized.participantUid) === null
    ) {
      throw new DurableLedgerInvariantError(
        "CreateGrant participant is not admitted to its scoped Space");
    }
  }
  const scopeKey = canonicalProtoBytes(GrantScopeSchema, scope);
  const naturalParticipantUid = input.normalized.participantUid ?? "";
  const live = database.query(
    `SELECT grant_uid, message, message_sha256
     FROM grants
     WHERE terminal_audit_seq IS NULL
       AND principal_uid = ?
       AND natural_participant_uid = ?
       AND capability = ?
       AND scope_kind = ?
       AND scope_key = ?
       AND decision = ?`).get(
    input.normalized.principalUid,
    naturalParticipantUid,
    input.normalized.capability,
    grantScopeKindCode(scope),
    scopeKey,
    input.normalized.decision) as {
    grant_uid: string;
    message: SQLiteBlob;
    message_sha256: SQLiteBlob;
  } | null;
  const created = live === null;
  const grant = live === null
    ? create(GrantSchema, {
      grantUid: input.candidateGrantUid,
      capability: input.normalized.capability,
      level: input.normalized.level,
      decision: input.normalized.decision,
      principalUid: input.normalized.principalUid,
      ...(input.normalized.participantUid === undefined
        ? {}
        : { participantUid: input.normalized.participantUid }),
      scope: clone(GrantScopeSchema, scope),
      ...(input.normalized.expiresAt === undefined
        ? {}
        : {
          expiresAt: clone(
            TimestampSchema,
            input.normalized.expiresAt),
        }),
      createdAt: timestamp(input.at),
      createdByPrincipalUid: input.actor.principalUid,
      reason: input.normalized.reason,
    })
    : decodeStoredCanonical(
      GrantSchema,
      live.message,
      "stored live Grant is invalid during CreateGrant");
  if (live !== null) {
    if (!bytesEqual(live.message_sha256, sha256(live.message))) {
      throw new DurableLedgerInvariantError(
        "stored live Grant digest is invalid during CreateGrant");
    }
    grant.level = input.normalized.level;
    grant.expiresAt = input.normalized.expiresAt === undefined
      ? undefined
      : clone(TimestampSchema, input.normalized.expiresAt);
  }
  const grantBytes = canonicalProtoBytes(GrantSchema, grant);
  const grantSha256 = sha256(grantBytes);
  const auditEnvelope = appendGrantAuditInsideTransaction(database, grantAuditEventMaxFrameBytes, 
    input.head.hostUid,
    create(GrantAuditEventSchema, {
      kind: created
        ? {
          case: "grantCreated",
          value: create(GrantCreatedSchema, { grant }),
        }
        : {
          case: "grantUpdated",
          value: create(GrantUpdatedSchema, { grant }),
        },
    }),
    input.actor.principalUid,
    input.actor.participantUid,
    input.at);
  const auditSeq = encodeSequence(auditEnvelope.seq);
  if (created) {
    database.query(
      `INSERT INTO grants(
         grant_uid, message, message_sha256, created_audit_seq,
         capability, principal_uid, participant_uid,
         natural_participant_uid, scope_kind, scope_key,
         decision, level, expires_seconds, expires_nanos, revoked,
         current_audit_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(
      grant.grantUid,
      grantBytes,
      grantSha256,
      auditSeq,
      grant.capability,
      grant.principalUid,
      grant.participantUid ?? null,
      naturalParticipantUid,
      grantScopeKindCode(scope),
      scopeKey,
      grant.decision,
      grant.level,
      grant.expiresAt === undefined
        ? null
        : Number(grant.expiresAt.seconds),
      grant.expiresAt?.nanos ?? null,
      auditSeq);
  } else {
    const closed = database.query(
      `UPDATE grant_versions SET valid_to_audit_seq = ?
       WHERE grant_uid = ? AND valid_to_audit_seq IS NULL`).run(auditSeq, grant.grantUid);
    if (closed.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "CreateGrant update version close CAS lost");
    }
    const updated = database.query(
      `UPDATE grants
       SET message = ?, message_sha256 = ?, level = ?,
           expires_seconds = ?, expires_nanos = ?,
           current_audit_seq = ?
       WHERE grant_uid = ? AND terminal_audit_seq IS NULL`).run(
      grantBytes,
      grantSha256,
      grant.level,
      grant.expiresAt === undefined
        ? null
        : Number(grant.expiresAt.seconds),
      grant.expiresAt?.nanos ?? null,
      auditSeq,
      grant.grantUid);
    if (updated.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "CreateGrant update projection CAS lost");
    }
  }
  database.query(
    `INSERT INTO grant_versions(
       grant_uid, valid_from_audit_seq, valid_to_audit_seq,
       message, message_sha256
     ) VALUES (?, ?, NULL, ?, ?)`).run(grant.grantUid, auditSeq, grantBytes, grantSha256);
  return { grant, created, auditEnvelope };
}

export function validateGrantPromptSubstrateInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined,
  grantPromptPolicy: DurableGrantPromptPolicy | undefined): void {
  const expectedTriggers = [
    [
      "grant_prompt_policy_authority_update",
      `CREATE TRIGGER grant_prompt_policy_authority_update
       BEFORE UPDATE ON grant_prompt_policy_authority BEGIN
         SELECT RAISE(ABORT, 'Grant prompt policy authority is immutable');
       END`,
    ],
    [
      "grant_prompt_policy_authority_delete",
      `CREATE TRIGGER grant_prompt_policy_authority_delete
       BEFORE DELETE ON grant_prompt_policy_authority BEGIN
         SELECT RAISE(ABORT, 'Grant prompt policy authority is permanent');
       END`,
    ],
    [
      "grant_prompt_asks_static_update",
      `CREATE TRIGGER grant_prompt_asks_static_update
       BEFORE UPDATE OF
         ask_uid, space_uid, thread_uid, asking_participant_uid,
         context, context_sha256, principal_uid, natural_participant_uid,
         capability, level, natural_space_uid, natural_terminal_uid,
         natural_path, prompt_key_sha256, raised_space_seq,
         initial_evaluation_audit_seq, policy_revision_sha256,
         identity_sha256
       ON grant_prompt_asks BEGIN
         SELECT RAISE(ABORT, 'Grant prompt identity is immutable');
       END`,
    ],
    [
      "grant_prompt_asks_resolution_update",
      `CREATE TRIGGER grant_prompt_asks_resolution_update
       BEFORE UPDATE OF resolved_space_seq, resolved_grant_audit_seq
       ON grant_prompt_asks
       WHEN OLD.resolved_space_seq IS NOT NULL OR
            OLD.resolved_grant_audit_seq IS NOT NULL OR
            NEW.resolved_space_seq IS NULL OR
            NEW.resolved_grant_audit_seq IS NULL
       BEGIN
         SELECT RAISE(ABORT, 'Grant prompt resolves exactly once');
       END`,
    ],
    [
      "grant_prompt_asks_delete",
      `CREATE TRIGGER grant_prompt_asks_delete
       BEFORE DELETE ON grant_prompt_asks BEGIN
         SELECT RAISE(ABORT, 'Grant prompts are append-only');
       END`,
    ],
    [
      "work_start_prompt_actions_update",
      `CREATE TRIGGER work_start_prompt_actions_update
       BEFORE UPDATE ON work_start_prompt_actions BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt action is immutable');
       END`,
    ],
    [
      "work_start_prompt_actions_delete",
      `CREATE TRIGGER work_start_prompt_actions_delete
       BEFORE DELETE ON work_start_prompt_actions BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt actions are append-only');
       END`,
    ],
    [
      "work_start_prompt_evaluations_update",
      `CREATE TRIGGER work_start_prompt_evaluations_update
       BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
       END`,
    ],
    [
      "work_start_prompt_evaluations_delete",
      `CREATE TRIGGER work_start_prompt_evaluations_delete
       BEFORE DELETE ON work_start_prompt_evaluations BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt evaluations are append-only');
       END`,
    ],
    [
      "work_start_prompt_evaluations_v59_insert",
      `CREATE TRIGGER work_start_prompt_evaluations_v59_insert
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
       END`,
    ],
    [
      "grant_prompt_resolutions_update",
      `CREATE TRIGGER grant_prompt_resolutions_update
       BEFORE UPDATE ON grant_prompt_resolutions BEGIN
         SELECT RAISE(ABORT, 'Grant prompt resolution is immutable');
       END`,
    ],
    [
      "grant_prompt_resolutions_delete",
      `CREATE TRIGGER grant_prompt_resolutions_delete
       BEFORE DELETE ON grant_prompt_resolutions BEGIN
         SELECT RAISE(ABORT, 'Grant prompt resolutions are append-only');
       END`,
    ],
    [
      "grant_prompt_resolutions_v58_insert",
      `CREATE TRIGGER grant_prompt_resolutions_v58_insert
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
       END`,
    ],
    [
      "grant_once_authorizations_static_update",
      `CREATE TRIGGER grant_once_authorizations_static_update
       BEFORE UPDATE OF
         ask_uid, owner_principal_uid, owner_method,
         owner_idempotency_key, context_sha256,
         resolution_audit_seq, authorization_sha256
       ON grant_once_authorizations BEGIN
         SELECT RAISE(ABORT, 'Grant once authorization identity is immutable');
       END`,
    ],
    [
      "grant_once_authorizations_state_update",
      `CREATE TRIGGER grant_once_authorizations_state_update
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
       END`,
    ],
    [
      "grant_once_authorizations_delete",
      `CREATE TRIGGER grant_once_authorizations_delete
       BEFORE DELETE ON grant_once_authorizations BEGIN
         SELECT RAISE(ABORT, 'Grant once authorizations are append-only');
       END`,
    ],
    [
      "work_start_prompt_refusals_update",
      `CREATE TRIGGER work_start_prompt_refusals_update
       BEFORE UPDATE ON work_start_prompt_refusals BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt refusal is immutable');
       END`,
    ],
    [
      "work_start_prompt_refusals_delete",
      `CREATE TRIGGER work_start_prompt_refusals_delete
       BEFORE DELETE ON work_start_prompt_refusals BEGIN
         SELECT RAISE(ABORT, 'Work Start prompt refusals are append-only');
       END`,
    ],
  ] as const;
  for (const [name, expected] of expectedTriggers) {
    const trigger = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
    if (canonicalSql(trigger?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        `Grant prompt substrate trigger is invalid: ${name}`);
    }
  }
  for (const [name, expected] of [
    [
      "grant_prompt_asks_one_pending_context",
      `CREATE UNIQUE INDEX grant_prompt_asks_one_pending_context
       ON grant_prompt_asks(prompt_key_sha256)
       WHERE resolved_space_seq IS NULL`,
    ],
    [
      "work_start_prompt_evaluations_ask",
      `CREATE INDEX work_start_prompt_evaluations_ask
       ON work_start_prompt_evaluations(
         ask_uid, owner_principal_uid, method, idempotency_key,
         evaluation_index
       )`,
    ],
    [
      "grant_prompt_asks_initial_evaluation",
      `CREATE UNIQUE INDEX grant_prompt_asks_initial_evaluation
       ON grant_prompt_asks(initial_evaluation_audit_seq)`,
    ],
    [
      "grant_prompt_resolutions_answer_idempotency",
      `CREATE UNIQUE INDEX grant_prompt_resolutions_answer_idempotency
       ON grant_prompt_resolutions(
         answering_principal_uid, answer_idempotency_key
       )
       WHERE answering_principal_uid IS NOT NULL`,
    ],
    [
      "work_start_prompt_refusals_ask",
      `CREATE INDEX work_start_prompt_refusals_ask
       ON work_start_prompt_refusals(
         ask_uid, owner_principal_uid, method, idempotency_key
       )`,
    ],
  ] as const) {
    const index = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) as { sql: string | null } | null;
    if (canonicalSql(index?.sql ?? null) !== canonicalSql(expected)) {
      throw new DurableLedgerInvariantError(
        "Grant prompt substrate index is invalid");
    }
  }
  validateResolvedGrantPromptsInsideTransaction(database);
  validatePendingWorkStartPromptsInsideTransaction(database, grantAuditEventMaxFrameBytes, grantEvaluatorAuthority, grantEvaluatorAuthorityRevisionSha256, grantPromptPolicy);
  validateAdditionalWorkStartPromptEpochsInsideTransaction(database, grantEvaluatorAuthority, grantEvaluatorAuthorityRevisionSha256);
}

export function validateGrantAuditQueryProjectionInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  records: readonly {
    readonly seq: SQLiteBlob;
    readonly envelope: SQLiteBlob;
    readonly actor_principal_uid: string | null;
    readonly envelope_sha256: SQLiteBlob;
  }[]): void {
  const queryRows = database.query(
    `SELECT seq, kind, occurred_seconds, occurred_nanos, source_sha256
     FROM grant_audit_query_records ORDER BY seq`).all() as Array<{
    seq: SQLiteBlob;
    kind: number;
    occurred_seconds: number;
    occurred_nanos: number;
    source_sha256: SQLiteBlob;
  }>;
  if (queryRows.length !== records.length) {
    throw new DurableLedgerInvariantError(
      "Grant audit query projection has incomplete record coverage");
  }
  records.forEach((row, index) => {
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Grant audit query envelope is invalid");
    const projection = grantAuditQueryProjectionInsideTransaction(database, 
      envelope,
      row.actor_principal_uid ?? undefined);
    const queryRow = queryRows[index];
    const encodedSequence = encodeSequence(envelope.seq);
    const principalRows = database.query(
      `SELECT principal_uid FROM grant_audit_query_principals
       WHERE seq = ? ORDER BY principal_uid COLLATE BINARY`).all(encodedSequence) as Array<{ principal_uid: string }>;
    const capabilityRows = database.query(
      `SELECT capability FROM grant_audit_query_capabilities
       WHERE seq = ? ORDER BY capability COLLATE BINARY`).all(encodedSequence) as Array<{ capability: string }>;
    if (
      queryRow === undefined ||
      !bytesEqual(queryRow.seq, encodedSequence) ||
      queryRow.kind !== projection.kind ||
      queryRow.occurred_seconds !== projection.occurredSeconds ||
      queryRow.occurred_nanos !== projection.occurredNanos ||
      !bytesEqual(queryRow.source_sha256, projection.sourceSha256) ||
      JSON.stringify(principalRows.map(({ principal_uid }) =>
        principal_uid
      )) !== JSON.stringify(projection.principalUids) ||
      JSON.stringify(capabilityRows.map(({ capability }) =>
        capability
      )) !== JSON.stringify(projection.capabilities)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit query projection is invalid");
    }
    requireGrantAuditQueryRecordFrameCapacity(grantAuditEventMaxFrameBytes, projection.record);
  });
}
