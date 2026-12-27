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
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Grant,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AskSchema,
  type AutonomySession,
  EvaluateGrantRequestSchema,
  GrantAuditKind,
  GrantAuditEventSchema,
  GrantAuditRecordSchema,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  GrantAuditQueryProjection,
  bytesEqual,
  compareUtf8,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  requireMessage,
  requireTypedUID,
  requireUID,
  sha256,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  DurableGrantAskAnswerResult,
  DurableIdempotencyKey,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";

export function grantAskAnswerReplayInsideTransaction(
  database: Database,
  request: AnswerAskRequest,
  principalUid: string,
  requestSha256: Uint8Array,
): DurableGrantAskAnswerResult | undefined {
  const replay = database.query(
    `SELECT ask_uid, answer_request_sha256, answer_response
     FROM grant_prompt_resolutions
     WHERE answering_principal_uid = ? AND answer_idempotency_key = ?`,
  ).get(principalUid, request.idempotencyKey) as {
    ask_uid: string;
    answer_request_sha256: SQLiteBlob;
    answer_response: SQLiteBlob;
  } | null;
  if (replay === null) return undefined;
  if (
    replay.ask_uid !== request.askUid ||
    !bytesEqual(replay.answer_request_sha256, requestSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "AnswerAsk idempotency key conflicts with a different request",
    );
  }
  return {
    response: decodeStoredCanonical(
      AnswerAskResponseSchema,
      replay.answer_response,
      "stored Grant AnswerAsk response is invalid",
    ),
    envelopes: [],
    grantAuditEnvelopes: [],
    replayed: true,
  };
}

export function grantAuditSequenceInsideTransaction(
  database: Database,
): bigint {
  const row = database.query(
    "SELECT last_seq FROM grant_audit_heads WHERE singleton = 1",
  ).get() as { last_seq: SQLiteBlob } | null;
  return row === null ? 0n : decodeSequence(row.last_seq);
}

export function grantSetAtAuditSequenceInsideTransaction(
  database: Database,
  asOfSeq: bigint): {
  readonly grants: readonly Grant[];
  readonly digestSha256: Uint8Array;
} {
  const encoded = encodeSequence(asOfSeq);
  const rows = database.query(
    `SELECT grant_uid, valid_from_audit_seq, message, message_sha256
     FROM grant_versions
     WHERE valid_from_audit_seq <= ?
       AND (valid_to_audit_seq IS NULL OR valid_to_audit_seq > ?)
     ORDER BY grant_uid`,
  ).all(encoded, encoded) as Array<{
    grant_uid: string;
    valid_from_audit_seq: SQLiteBlob;
    message: SQLiteBlob;
    message_sha256: SQLiteBlob;
  }>;
  const grants: Grant[] = [];
  const digestComponents: Uint8Array[] = [encoded];
  for (const row of rows) {
    const grant = decodeStoredCanonical(
      GrantSchema,
      row.message,
      "stored historical Grant is invalid",
    );
    if (
      grant.grantUid !== row.grant_uid ||
      !bytesEqual(row.message_sha256, sha256(row.message))
    ) {
      throw new DurableLedgerInvariantError(
        "historical Grant version projection is invalid",
      );
    }
    grants.push(grant);
    digestComponents.push(
      UTF8_ENCODER.encode(row.grant_uid),
      row.valid_from_audit_seq,
      row.message_sha256,
    );
  }
  return {
    grants,
    digestSha256: framedSha256(
      "spaces.v1/work-eligibility-grant-set/v1",
      digestComponents,
    ),
  };
}

export function availableGrantOnceAuthorizationForStageInsideTransaction(
  database: Database,
  idempotency: DurableIdempotencyKey,
  subjectKind: 1 | 2,
  contextSha256: Uint8Array,
): { readonly authorizationSha256: Uint8Array } | undefined {
  const rows = database.query(
    `SELECT authorization.authorization_sha256,
            authorization.context_sha256,
            evaluation.subject_kind
     FROM grant_once_authorizations AS authorization
     JOIN grant_prompt_asks AS prompt
       ON prompt.ask_uid = authorization.ask_uid
     JOIN work_start_prompt_evaluations AS evaluation
       ON evaluation.evaluation_audit_seq =
          prompt.initial_evaluation_audit_seq
     WHERE authorization.owner_principal_uid = ?
       AND authorization.owner_method = ?
       AND authorization.owner_idempotency_key = ?
       AND authorization.state = 1
     ORDER BY authorization.resolution_audit_seq`,
  ).all(
    idempotency.principalUid,
    idempotency.method,
    idempotency.key,
  ) as Array<{
    authorization_sha256: SQLiteBlob;
    context_sha256: SQLiteBlob;
    subject_kind: number;
  }>;
  const matching = rows.filter((row) =>
    row.subject_kind === subjectKind &&
    bytesEqual(row.context_sha256, contextSha256)
  );
  if (matching.length > 1) {
    throw new DurableLedgerInvariantError(
      "Work Start retry has ambiguous one-time authorization",
    );
  }
  return matching.length === 0
    ? undefined
    : {
      authorizationSha256:
        new Uint8Array(matching[0]!.authorization_sha256),
    };
}

export function requireUnusedGrantPromptChallengeInsideTransaction(
  database: Database,
  challengeNonce: Uint8Array,
): void {
  for (
    const row of database.query(
      "SELECT message FROM asks ORDER BY ask_uid",
    ).all() as Array<{ message: SQLiteBlob }>
  ) {
    const existing = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored Ask is invalid",
    );
    const approval = existing.detail.case === "approval" &&
        existing.detail.value.approval.case === "grant"
      ? existing.detail.value.approval.value
      : undefined;
    if (
      approval !== undefined &&
      bytesEqual(approval.challengeNonce, challengeNonce)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant prompt challenge nonce was already used",
      );
    }
  }
}

export function insertGrantAuditQueryProjectionInsideTransaction(
  database: Database,
  projection: GrantAuditQueryProjection,
): void {
  database.query(
    `INSERT INTO grant_audit_query_records(
       seq, kind, occurred_seconds, occurred_nanos, source_sha256
     ) VALUES (?, ?, ?, ?, ?)`,
  ).run(
    encodeSequence(projection.record.seq),
    projection.kind,
    projection.occurredSeconds,
    projection.occurredNanos,
    projection.sourceSha256,
  );
  const encodedSequence = encodeSequence(projection.record.seq);
  for (const principalUid of projection.principalUids) {
    database.query(
      `INSERT INTO grant_audit_query_principals(seq, principal_uid)
       VALUES (?, ?)`,
    ).run(encodedSequence, principalUid);
  }
  for (const capability of projection.capabilities) {
    database.query(
      `INSERT INTO grant_audit_query_capabilities(seq, capability)
       VALUES (?, ?)`,
    ).run(encodedSequence, capability);
  }
}

export function grantAuditQueryProjectionInsideTransaction(
  database: Database,
  envelope: EventEnvelope,
  actorPrincipalUid: string | undefined,
): GrantAuditQueryProjection {
  if (
    envelope.stream?.kind !== StreamKind.GRANT_AUDIT ||
    envelope.event.case !== "grantAudit" ||
    envelope.seq <= 0n ||
    envelope.emittedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Grant audit query source envelope is invalid",
    );
  }
  const occurredAt = clone(TimestampSchema, envelope.emittedAt);
  timestampScalar(occurredAt, "Grant audit occurred_at");
  if (actorPrincipalUid !== undefined) {
    requireTypedUID(
      actorPrincipalUid,
      "pri",
      "Grant audit actor_principal_uid",
    );
  }
  const event = envelope.event.value;
  const principalUids = new Set<string>();
  const capabilities = new Set<string>();
  const addPrincipal = (principalUid: string) => {
    requireTypedUID(
      principalUid,
      "pri",
      "Grant audit subject principal_uid",
    );
    principalUids.add(principalUid);
  };
  const addCapability = (capability: string) => {
    requireUID(capability, "Grant audit subject capability");
    capabilities.add(capability);
  };
  const addEvaluation = (
    context: MessageShape<typeof EvaluateGrantRequestSchema> | undefined,
  ) => {
    const exact = requireMessage(
      context,
      "Grant audit evaluation context",
    );
    addPrincipal(exact.principalUid);
    addCapability(exact.capability);
  };
  const addGrant = (grant: Grant | undefined) => {
    const exact = requireMessage(grant, "Grant audit Grant");
    addPrincipal(exact.principalUid);
    addCapability(exact.capability);
  };
  const addAutonomy = (session: AutonomySession | undefined) => {
    const exact = requireMessage(
      session,
      "Grant audit AutonomySession",
    );
    addPrincipal(exact.delegatePrincipalUid);
    const autonomyEnvelope = requireMessage(
      exact.envelope,
      "Grant audit AutonomySession.envelope",
    );
    for (const allowance of autonomyEnvelope.capabilityAllowances) {
      addCapability(allowance.capability);
    }
  };
  const addApprovalAsk = (askUid: string) => {
    requireTypedUID(askUid, "ask", "Grant audit Ask uid");
    const row = database.query(
      "SELECT message FROM asks WHERE ask_uid = ?",
    ).get(askUid) as { message: SQLiteBlob } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError(
        "Grant audit query projection lacks its referenced Ask",
      );
    }
    const ask = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored Grant audit Ask is invalid",
    );
    const approval = ask.detail.case === "approval"
      ? ask.detail.value.approval
      : undefined;
    if (approval?.case === "grant") {
      addEvaluation(approval.value.context);
      return;
    }
    if (approval?.case === "autonomy") {
      addPrincipal(approval.value.delegatePrincipalUid);
      for (const variant of approval.value.variants) {
        const autonomyEnvelope = requireMessage(
          variant.envelope,
          "Grant audit AutonomyApprovalVariant.envelope",
        );
        for (const allowance of autonomyEnvelope.capabilityAllowances) {
          addCapability(allowance.capability);
        }
      }
      return;
    }
    throw new DurableLedgerInvariantError(
      "Grant audit query projection references a non-approval Ask",
    );
  };
  let kind: GrantAuditKind;
  switch (event.kind.case) {
    case "evaluationDenied":
      kind = GrantAuditKind.EVALUATION_DENIED;
      addEvaluation(event.kind.value.context);
      break;
    case "evaluationPrompted":
      kind = GrantAuditKind.EVALUATION_PROMPTED;
      addEvaluation(event.kind.value.context);
      break;
    case "promptResolved":
      kind = GrantAuditKind.PROMPT_RESOLVED;
      addApprovalAsk(event.kind.value.askUid);
      break;
    case "grantCreated":
      kind = GrantAuditKind.GRANT_CREATED;
      addGrant(event.kind.value.grant);
      break;
    case "grantUpdated":
      kind = GrantAuditKind.GRANT_UPDATED;
      addGrant(event.kind.value.grant);
      break;
    case "grantRevoked":
      kind = GrantAuditKind.GRANT_REVOKED;
      addGrant(event.kind.value.grant);
      break;
    case "grantExpired":
      kind = GrantAuditKind.GRANT_EXPIRED;
      addGrant(event.kind.value.grant);
      break;
    case "principalCreated":
      kind = GrantAuditKind.PRINCIPAL_CREATED;
      addPrincipal(requireMessage(
        event.kind.value.principal,
        "Grant audit PrincipalCreated.principal",
      ).principalUid);
      break;
    case "principalKeyAdded":
      kind = GrantAuditKind.PRINCIPAL_KEY_ADDED;
      addPrincipal(event.kind.value.principalUid);
      break;
    case "principalKeyRemoved":
      kind = GrantAuditKind.PRINCIPAL_KEY_REMOVED;
      addPrincipal(event.kind.value.principalUid);
      break;
    case "principalDisabled":
      kind = GrantAuditKind.PRINCIPAL_DISABLED;
      addPrincipal(requireMessage(
        event.kind.value.principal,
        "Grant audit PrincipalDisabled.principal",
      ).principalUid);
      break;
    case "autonomySessionStarted":
      kind = GrantAuditKind.AUTONOMY_SESSION_STARTED;
      addAutonomy(event.kind.value.session);
      break;
    case "autonomySessionEnded":
      kind = GrantAuditKind.AUTONOMY_SESSION_ENDED;
      addAutonomy(event.kind.value.session);
      break;
    case "autonomyDeviationPrompted":
      kind = GrantAuditKind.AUTONOMY_DEVIATION_PROMPTED;
      addApprovalAsk(event.kind.value.askUid);
      break;
    case "autonomySessionActivityRecorded":
      kind = GrantAuditKind.AUTONOMY_SESSION_ACTIVITY_RECORDED;
      addAutonomy(event.kind.value.session);
      break;
    default:
      throw new DurableLedgerInvariantError(
        "Grant audit query event kind is unsupported",
      );
  }
  const record = create(GrantAuditRecordSchema, {
    seq: envelope.seq,
    occurredAt,
    ...(actorPrincipalUid === undefined
      ? {}
      : { actorPrincipalUid }),
    event: clone(GrantAuditEventSchema, event),
  });
  const sourceSha256 = framedSha256(
    "spaceskit:grant-audit-query-source:v1",
    [
      encodeSequence(envelope.seq),
      canonicalProtoBytes(EventEnvelopeSchema, envelope),
      new Uint8Array([actorPrincipalUid === undefined ? 0 : 1]),
      Buffer.from(actorPrincipalUid ?? "", "utf8"),
    ],
  );
  return {
    record,
    kind,
    occurredSeconds: Number(occurredAt.seconds),
    occurredNanos: occurredAt.nanos,
    principalUids: [...principalUids].sort(compareUtf8),
    capabilities: [...capabilities].sort(compareUtf8),
    sourceSha256,
  };
}

export function insertExecutionLeaseGrantProjectionInsideTransaction(
  database: Database,
  lease: ExecutionLease,
): void {
  const insert = database.query(
    `INSERT INTO execution_lease_authorizing_grants(
       execution_lease_uid, ordinal, grant_uid
     ) VALUES (?, ?, ?)`,
  );
  const seen = new Set<string>();
  lease.authorizingGrantUids.forEach((grantUid, ordinal) => {
    requireTypedUID(
      grantUid,
      "grt",
      "ExecutionLease authorizing_grant_uids",
    );
    if (seen.has(grantUid)) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease authorizing Grant uids must be unique",
      );
    }
    seen.add(grantUid);
    insert.run(lease.executionLeaseUid, ordinal, grantUid);
  });
}

export function requireExecutionLeaseGrantProjectionInsideTransaction(
  database: Database,
  lease: ExecutionLease,
): void {
  const grants = database.query(
    `SELECT ordinal, grant_uid
     FROM execution_lease_authorizing_grants
     WHERE execution_lease_uid = ?
     ORDER BY ordinal`,
  ).all(lease.executionLeaseUid) as Array<{
    ordinal: number;
    grant_uid: string;
  }>;
  if (
    grants.length !== lease.authorizingGrantUids.length ||
    grants.some((grant, ordinal) =>
      grant.ordinal !== ordinal ||
      grant.grant_uid !== lease.authorizingGrantUids[ordinal]
    )
  ) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease authorizing Grant projection differs from its token",
    );
  }
}
