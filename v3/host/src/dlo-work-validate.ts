/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  create,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Grant,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerCommitMode,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  AskSchema,
  AskState,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  GrantDenialSchema,
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  WorkAttemptTrigger,
  WorkItemSchema,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  evaluateGrant,
} from "./grant-evaluator.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  boardEventActor,
  bytesEqual,
  canonicalSql,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  grantPromptRaisedAsk,
  sha256,
  timestampScalar,
  validateFoundationWorkItemTransition,
  workGrantPromptKeySha256,
  workGrantPromptOptions,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  principalAuthorizationSnapshotAtInsideTransaction,
  grantAuditSequenceInsideTransaction,
  grantSetAtAuditSequenceInsideTransaction,
  workItemAtBoardSequence,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableGrantPromptPolicy,
} from "./durable-space-ledger.ts";
import {
  UTF8_ENCODER,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";

import {
  DurableGrantEvaluatorAuthority,
} from "./durable-space-ledger.ts";
import {
  requireGrantAuditEventFrameCapacity,
} from "./dlo-grant.ts";

export function validateWorkStartEligibilityInsideTransaction(
  database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined): void {
  const expectedAuthorityUpdate = canonicalSql(
    `CREATE TRIGGER grant_evaluator_authority_update
     BEFORE UPDATE ON grant_evaluator_authority BEGIN
       SELECT RAISE(ABORT, 'Grant evaluator authority is immutable');
     END`);
  const expectedAuthorityDelete = canonicalSql(
    `CREATE TRIGGER grant_evaluator_authority_delete
     BEFORE DELETE ON grant_evaluator_authority BEGIN
       SELECT RAISE(ABORT, 'Grant evaluator authority is permanent');
     END`);
  const expectedEligibilityUpdate = canonicalSql(
    `CREATE TRIGGER work_start_eligibility_update
     BEFORE UPDATE ON work_start_eligibility BEGIN
       SELECT RAISE(ABORT, 'Work start eligibility is immutable');
     END`);
  const expectedEligibilityDelete = canonicalSql(
    `CREATE TRIGGER work_start_eligibility_delete
     BEFORE DELETE ON work_start_eligibility BEGIN
       SELECT RAISE(ABORT, 'Work start eligibility is append-only');
     END`);
  const expectedEligibilityV2Insert = canonicalSql(
    `CREATE TRIGGER work_start_eligibility_v2_insert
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
     END`);
  for (
    const [name, expected] of [
      ["grant_evaluator_authority_update", expectedAuthorityUpdate],
      ["grant_evaluator_authority_delete", expectedAuthorityDelete],
      ["work_start_eligibility_update", expectedEligibilityUpdate],
      ["work_start_eligibility_delete", expectedEligibilityDelete],
      ["work_start_eligibility_v2_insert", expectedEligibilityV2Insert],
    ] as const
  ) {
    const trigger = database.query(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
    if (canonicalSql(trigger?.sql ?? null) !== expected) {
      throw new DurableLedgerInvariantError(
        "Grant evaluator immutability trigger is invalid");
    }
  }
  const rows = database.query(
    `SELECT work_attempt_uid, work_item_uid, space_uid, method,
            idempotency_key, request, request_sha256,
            pre_work_item, pre_work_item_sha256,
            actor_context, actor_context_sha256,
            actor_response, actor_response_sha256,
            execution_context, execution_context_sha256,
            execution_response, execution_response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, attempt_board_seq, item_board_seq,
            evidence_version, grant_set_sha256,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            actor_principal_source_seq, actor_principal_source_digest,
            execution_principal_source_seq,
            execution_principal_source_digest,
            prompt_action_sha256,
            actor_once_authorization_sha256,
            execution_once_authorization_sha256,
            row_sha256
     FROM work_start_eligibility ORDER BY work_attempt_uid`).all() as Array<
    Record<string, SQLiteBlob | string | number | null>
  >;
  if (rows.length === 0) return;
  const authority = grantEvaluatorAuthority;
  const revision = grantEvaluatorAuthorityRevisionSha256;
  if (authority === undefined || revision === undefined) {
    throw new DurableLedgerInvariantError(
      "Work eligibility cannot validate without Grant evaluator authority");
  }
  const grantAuditHighWater = grantAuditSequenceInsideTransaction(database);
  for (const raw of rows) {
    const workAttemptUid = raw.work_attempt_uid as string;
    const workItemUid = raw.work_item_uid as string;
    const spaceUid = raw.space_uid as string;
    const method = raw.method as string;
    const idempotencyKey = raw.idempotency_key as string;
    const request = raw.request as SQLiteBlob;
    const preWorkItemBytes = raw.pre_work_item as SQLiteBlob;
    const actorContextBytes = raw.actor_context as SQLiteBlob;
    const actorResponseBytes = raw.actor_response as SQLiteBlob;
    const executionContextBytes = raw.execution_context as SQLiteBlob;
    const executionResponseBytes = raw.execution_response as SQLiteBlob;
    const evaluatedAtBytes = raw.evaluated_at as SQLiteBlob;
    const evaluatorRevisionSha256 =
      raw.evaluator_revision_sha256 as SQLiteBlob;
    const grantAuditAsOfSeq = raw.grant_audit_as_of_seq as SQLiteBlob;
    const attemptBoardSeq = raw.attempt_board_seq as SQLiteBlob;
    const itemBoardSeq = raw.item_board_seq as SQLiteBlob;
    const evidenceVersion = raw.evidence_version as number;
    const grantSetSha256 = raw.grant_set_sha256 as SQLiteBlob | null;
    const principalAuthorizationHostUid =
      raw.principal_authorization_host_uid as string | null;
    const principalAuthorizationAsOfSeq =
      raw.principal_authorization_as_of_seq as number | null;
    const principalAuthorizationAsOfDigest =
      raw.principal_authorization_as_of_digest as SQLiteBlob | null;
    const actorPrincipalSourceSeq =
      raw.actor_principal_source_seq as number | null;
    const actorPrincipalSourceDigest =
      raw.actor_principal_source_digest as SQLiteBlob | null;
    const executionPrincipalSourceSeq =
      raw.execution_principal_source_seq as number | null;
    const executionPrincipalSourceDigest =
      raw.execution_principal_source_digest as SQLiteBlob | null;
    const promptActionSha256 =
      raw.prompt_action_sha256 as SQLiteBlob | null;
    const actorOnceAuthorizationSha256 =
      raw.actor_once_authorization_sha256 as SQLiteBlob | null;
    const executionOnceAuthorizationSha256 =
      raw.execution_once_authorization_sha256 as SQLiteBlob | null;
    const legacyEvidence = evidenceVersion === 1;
    const promptEvidence = evidenceVersion === 3;
    if (
      evidenceVersion !== 1 &&
        evidenceVersion !== 2 &&
        evidenceVersion !== 3 ||
      (promptEvidence ? promptActionSha256 === null : (
        promptActionSha256 !== null ||
        actorOnceAuthorizationSha256 !== null ||
        executionOnceAuthorizationSha256 !== null
      )) ||
      (
        legacyEvidence &&
        (
          grantSetSha256 !== null ||
          principalAuthorizationHostUid !== null ||
          principalAuthorizationAsOfSeq !== null ||
          principalAuthorizationAsOfDigest !== null ||
          actorPrincipalSourceSeq !== null ||
          actorPrincipalSourceDigest !== null ||
          executionPrincipalSourceSeq !== null ||
          executionPrincipalSourceDigest !== null
        )
      ) ||
      (
        !legacyEvidence &&
        (
          grantSetSha256 === null ||
          principalAuthorizationHostUid === null ||
          principalAuthorizationAsOfSeq === null ||
          principalAuthorizationAsOfDigest === null ||
          actorPrincipalSourceSeq === null ||
          actorPrincipalSourceDigest === null ||
          executionPrincipalSourceSeq === null ||
          executionPrincipalSourceDigest === null
        )
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work eligibility evidence version is incoherent");
    }
    const expectedRowSha256 = framedSha256(
      legacyEvidence
        ? "spaces.v1/work-start-eligibility-row/v1"
        : promptEvidence
        ? "spaces.v1/work-start-eligibility-row/v3"
        : "spaces.v1/work-start-eligibility-row/v2",
      [
        ...(legacyEvidence
          ? []
          : [Uint8Array.of(promptEvidence ? 3 : 2)]),
        UTF8_ENCODER.encode(workAttemptUid),
        UTF8_ENCODER.encode(workItemUid),
        UTF8_ENCODER.encode(spaceUid),
        UTF8_ENCODER.encode(method),
        UTF8_ENCODER.encode(idempotencyKey),
        raw.request_sha256 as SQLiteBlob,
        raw.pre_work_item_sha256 as SQLiteBlob,
        raw.actor_context_sha256 as SQLiteBlob,
        raw.actor_response_sha256 as SQLiteBlob,
        raw.execution_context_sha256 as SQLiteBlob,
        raw.execution_response_sha256 as SQLiteBlob,
        evaluatedAtBytes,
        evaluatorRevisionSha256,
        grantAuditAsOfSeq,
        ...(legacyEvidence ? [] : [grantSetSha256!]),
        attemptBoardSeq,
        itemBoardSeq,
        ...(legacyEvidence
          ? []
          : [
            UTF8_ENCODER.encode(principalAuthorizationHostUid!),
            encodeSequence(BigInt(principalAuthorizationAsOfSeq!)),
            principalAuthorizationAsOfDigest!,
            encodeSequence(BigInt(actorPrincipalSourceSeq!)),
            actorPrincipalSourceDigest!,
            encodeSequence(BigInt(executionPrincipalSourceSeq!)),
            executionPrincipalSourceDigest!,
          ]),
        ...(promptEvidence
          ? [
            promptActionSha256!,
            actorOnceAuthorizationSha256 ?? new Uint8Array(),
            executionOnceAuthorizationSha256 ?? new Uint8Array(),
          ]
          : []),
      ]);
    const start = decodeStoredCanonical(
      StartWorkItemRequestSchema,
      request,
      "stored Work eligibility Start request is invalid");
    const preWorkItem = decodeStoredCanonical(
      WorkItemSchema,
      preWorkItemBytes,
      "stored Work eligibility item is invalid");
    const actorContext = decodeStoredCanonical(
      EvaluateGrantRequestSchema,
      actorContextBytes,
      "stored Work actor Grant context is invalid");
    const actorResponse = decodeStoredCanonical(
      EvaluateGrantResponseSchema,
      actorResponseBytes,
      "stored Work actor Grant response is invalid");
    const executionContext = decodeStoredCanonical(
      EvaluateGrantRequestSchema,
      executionContextBytes,
      "stored Work execution Grant context is invalid");
    const executionResponse = decodeStoredCanonical(
      EvaluateGrantResponseSchema,
      executionResponseBytes,
      "stored Work execution Grant response is invalid");
    const evaluatedAt = decodeStoredCanonical(
      TimestampSchema,
      evaluatedAtBytes,
      "stored Work eligibility time is invalid");
    const evaluatedAtUnixNanos = timestampScalar(
      evaluatedAt,
      "stored Work eligibility evaluated_at");
    const grantAuditSequence = decodeSequence(grantAuditAsOfSeq);
    if (grantAuditSequence > grantAuditHighWater) {
      throw new DurableLedgerInvariantError(
        "stored Work eligibility Grant high-water is in the future");
    }
    const historicalGrantSet = legacyEvidence
      ? { grants: [] as readonly Grant[], digestSha256: undefined }
      : grantSetAtAuditSequenceInsideTransaction(database, 
        grantAuditSequence);
    let actorPrincipalActive = true;
    let executionPrincipalActive = true;
    if (!legacyEvidence) {
      if (
        !Number.isSafeInteger(principalAuthorizationAsOfSeq) ||
        principalAuthorizationAsOfSeq! < 1 ||
        !Number.isSafeInteger(actorPrincipalSourceSeq) ||
        actorPrincipalSourceSeq! < 1 ||
        !Number.isSafeInteger(executionPrincipalSourceSeq) ||
        executionPrincipalSourceSeq! < 1 ||
        actorPrincipalSourceSeq! > principalAuthorizationAsOfSeq! ||
        executionPrincipalSourceSeq! > principalAuthorizationAsOfSeq! ||
        !bytesEqual(grantSetSha256!, historicalGrantSet.digestSha256!)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work eligibility historical coordinates are invalid");
      }
      const headRow = database.query(
        `SELECT host_uid, row_digest_sha256
         FROM principal_authorization_mirror_changes WHERE seq = ?`).get(principalAuthorizationAsOfSeq!) as {
        host_uid: string;
        row_digest_sha256: SQLiteBlob;
      } | null;
      const actorPrincipal =
        principalAuthorizationSnapshotAtInsideTransaction(database, 
          actorContext.principalUid,
          principalAuthorizationAsOfSeq!);
      const executionPrincipal =
        principalAuthorizationSnapshotAtInsideTransaction(database, 
          executionContext.principalUid,
          principalAuthorizationAsOfSeq!);
      if (
        headRow === null ||
        headRow.host_uid !== principalAuthorizationHostUid ||
        !bytesEqual(
          headRow.row_digest_sha256,
          principalAuthorizationAsOfDigest!) ||
        actorPrincipal === undefined ||
        actorPrincipal.sourceSeq !== actorPrincipalSourceSeq ||
        !bytesEqual(
          actorPrincipal.sourceDigestSha256,
          actorPrincipalSourceDigest!) ||
        executionPrincipal === undefined ||
        executionPrincipal.sourceSeq !== executionPrincipalSourceSeq ||
        !bytesEqual(
          executionPrincipal.sourceDigestSha256,
          executionPrincipalSourceDigest!)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work eligibility Principal history is invalid");
      }
      actorPrincipalActive =
        actorPrincipal.principal.disabledAt === undefined;
      executionPrincipalActive =
        executionPrincipal.principal.disabledAt === undefined;
    }
    const actorEvaluation = evaluateGrant({
      ...authority,
      principalActive: actorPrincipalActive,
      grants: historicalGrantSet.grants,
      context: actorContext,
      evaluatedAtUnixNanos,
    });
    const executionEvaluation = evaluateGrant({
      ...authority,
      principalActive: executionPrincipalActive,
      grants: historicalGrantSet.grants,
      context: executionContext,
      evaluatedAtUnixNanos,
    });
    const promptAction = promptEvidence
      ? database.query(
        `SELECT action_sha256 FROM work_start_prompt_actions
         WHERE owner_principal_uid = ? AND method = ?
           AND idempotency_key = ?`).get(actorContext.principalUid, method, idempotencyKey) as {
        action_sha256: SQLiteBlob;
      } | null
      : null;
    const validateConsumedOnce = (
      authorizationSha256: SQLiteBlob | null,
      rawDecision: GrantDecision): boolean => {
      if (authorizationSha256 === null) {
        return rawDecision === GrantDecision.ALLOW;
      }
      const authorization = database.query(
        `SELECT state, consumed_work_attempt_uid,
                consumed_eligibility_sha256
         FROM grant_once_authorizations
         WHERE authorization_sha256 = ?`).get(authorizationSha256) as {
        state: number;
        consumed_work_attempt_uid: string | null;
        consumed_eligibility_sha256: SQLiteBlob | null;
      } | null;
      return (
        rawDecision === GrantDecision.ALLOW ||
        rawDecision === GrantDecision.PROMPT
      ) &&
        authorization?.state === 2 &&
        authorization.consumed_work_attempt_uid === workAttemptUid &&
        authorization.consumed_eligibility_sha256 !== null &&
        bytesEqual(
          authorization.consumed_eligibility_sha256,
          expectedRowSha256);
    };
    const idempotency = database.query(
      `SELECT request, result_type, result FROM idempotency_results
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
      actorContext.principalUid,
      method,
      idempotencyKey) as {
      request: SQLiteBlob;
      result_type: string;
      result: SQLiteBlob;
    } | null;
    const response = idempotency === null
      ? undefined
      : decodeStoredCanonical(
        StartWorkItemResponseSchema,
        idempotency.result,
        "stored eligible Work response is invalid");
    const attemptEnvelopeRow = database.query(
      "SELECT envelope FROM board_events WHERE space_uid = ? AND seq = ?").get(spaceUid, attemptBoardSeq) as { envelope: SQLiteBlob } | null;
    const itemEnvelopeRow = database.query(
      "SELECT envelope FROM board_events WHERE space_uid = ? AND seq = ?").get(spaceUid, itemBoardSeq) as { envelope: SQLiteBlob } | null;
    const attemptEnvelope = attemptEnvelopeRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        attemptEnvelopeRow.envelope,
        "stored Work eligibility attempt Board event is invalid");
    const itemEnvelope = itemEnvelopeRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        itemEnvelopeRow.envelope,
        "stored Work eligibility item Board event is invalid");
    const createdAttempt =
      attemptEnvelope?.event.case === "board" &&
        attemptEnvelope.event.value.event.case === "workAttemptCreated"
        ? attemptEnvelope.event.value.event.value.workAttempt
        : undefined;
    const startedItem =
      itemEnvelope?.event.case === "board" &&
        itemEnvelope.event.value.event.case === "workItemUpdated"
        ? itemEnvelope.event.value.event.value.workItem
        : undefined;
    const attemptActor = attemptEnvelope?.event.case === "board"
      ? boardEventActor(attemptEnvelope.event.value)
      : undefined;
    const historicalPreWorkItem = workItemAtBoardSequence(database, 
      spaceUid,
      workItemUid,
      decodeSequence(attemptBoardSeq) - 1n);
    if (
      start.workItemUid !== workItemUid ||
      start.idempotencyKey !== idempotencyKey ||
      start.expectedRevisionCount !== preWorkItem.revisionCount ||
      preWorkItem.workItemUid !== workItemUid ||
      preWorkItem.spaceUid !== spaceUid ||
      method !==
        `spaces.v1.WorkService/StartWorkItem/${workItemUid}` ||
      (
        legacyEvidence &&
        actorContext.principalUid !== authority.localOwnerPrincipalUid
      ) ||
      actorContext.principalUid !== attemptActor?.principalUid ||
      actorContext.participantUid !== attemptActor?.participantUid ||
      (
        legacyEvidence &&
        executionContext.principalUid !==
          authority.localOwnerPrincipalUid
      ) ||
      executionContext.participantUid !==
        preWorkItem.executionParticipantUid ||
      executionContext.principalUid !== preWorkItem.executionPrincipalUid ||
      actorContext.capability !== "profile.work/1" ||
      executionContext.capability !== "profile.work/1" ||
      actorContext.level !== GrantLevel.EXECUTE ||
      executionContext.level !== GrantLevel.EXECUTE ||
      actorContext.spaceUid !== spaceUid ||
      executionContext.spaceUid !== spaceUid ||
      !validateConsumedOnce(
        actorOnceAuthorizationSha256,
        actorResponse.decision) ||
      !validateConsumedOnce(
        executionOnceAuthorizationSha256,
        executionResponse.decision) ||
      !equals(
        EvaluateGrantResponseSchema,
        actorResponse,
        actorEvaluation.response) ||
      !equals(
        EvaluateGrantResponseSchema,
        executionResponse,
        executionEvaluation.response) ||
      (
        promptEvidence &&
        (
          promptAction === null ||
          !bytesEqual(
            promptAction.action_sha256,
            promptActionSha256!)
        )
      ) ||
      !bytesEqual(evaluatorRevisionSha256, revision) ||
      decodeSequence(itemBoardSeq) !== decodeSequence(attemptBoardSeq) + 1n ||
      historicalPreWorkItem === undefined ||
      !equals(
        WorkItemSchema,
        historicalPreWorkItem,
        preWorkItem) ||
      createdAttempt?.workAttemptUid !== workAttemptUid ||
      createdAttempt.workItemUid !== workItemUid ||
      createdAttempt.trigger !== WorkAttemptTrigger.MANUAL ||
      !equals(TimestampSchema, createdAttempt.createdAt!, evaluatedAt) ||
      !equals(TimestampSchema, createdAttempt.updatedAt!, evaluatedAt) ||
      startedItem?.workItemUid !== workItemUid ||
      startedItem.lastAttemptUid !== workAttemptUid ||
      startedItem.state !== WorkItemState.RUNNING ||
      startedItem.revisionCount !== preWorkItem.revisionCount + 1n ||
      validateFoundationWorkItemTransition(preWorkItem, startedItem) !==
        "started" ||
      response?.workAttempt?.workAttemptUid !== workAttemptUid ||
      idempotency?.result_type !== StartWorkItemResponseSchema.typeName ||
      !bytesEqual(idempotency?.request ?? new Uint8Array(), request) ||
      !bytesEqual(raw.request_sha256 as SQLiteBlob, sha256(request)) ||
      !bytesEqual(
        raw.pre_work_item_sha256 as SQLiteBlob,
        sha256(preWorkItemBytes)) ||
      !bytesEqual(
        raw.actor_context_sha256 as SQLiteBlob,
        sha256(actorContextBytes)) ||
      !bytesEqual(
        raw.actor_response_sha256 as SQLiteBlob,
        sha256(actorResponseBytes)) ||
      !bytesEqual(
        raw.execution_context_sha256 as SQLiteBlob,
        sha256(executionContextBytes)) ||
      !bytesEqual(
        raw.execution_response_sha256 as SQLiteBlob,
        sha256(executionResponseBytes)) ||
      !bytesEqual(raw.row_sha256 as SQLiteBlob, expectedRowSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work start eligibility evidence is invalid");
    }
  }
}

export function validatePendingWorkStartPromptsInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined,
  grantPromptPolicy: DurableGrantPromptPolicy | undefined): void {
  const actions = database.query(
    `SELECT owner_principal_uid, method, idempotency_key,
            work_item_uid, space_uid, request, request_sha256,
            pre_work_item, pre_work_item_sha256, board_as_of_seq,
            actor_participant_uid, actor_client_uid, action_sha256
     FROM work_start_prompt_actions
     ORDER BY owner_principal_uid, method, idempotency_key`).all() as Array<Record<string, SQLiteBlob | string | number | null>>;
  const promptCount = (
    database.query(
      `SELECT COUNT(*) AS count
       FROM grant_prompt_asks AS prompt
       JOIN work_start_prompt_evaluations AS evaluation
         ON evaluation.evaluation_audit_seq =
            prompt.initial_evaluation_audit_seq
       WHERE evaluation.evaluation_index = 1`).get() as { count: number }
  ).count;
  const evaluationCount = (
    database.query(
      `SELECT COUNT(*) AS count FROM work_start_prompt_evaluations
       WHERE evaluation_index = 1`).get() as { count: number }
  ).count;
  if (
    actions.length === 0
      ? promptCount !== 0 || evaluationCount !== 0
      : promptCount === 0 || evaluationCount < actions.length
  ) {
    throw new DurableLedgerInvariantError(
      "pending Work prompt coverage is incomplete");
  }
  if (actions.length === 0) return;
  const authority = grantEvaluatorAuthority;
  const evaluatorRevision = grantEvaluatorAuthorityRevisionSha256;
  const policy = grantPromptPolicy;
  if (
    authority === undefined ||
    evaluatorRevision === undefined ||
    policy === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "pending Work prompts require exact runtime authority");
  }
  const coveredPromptAudits = new Set<string>();
  const coveredAskUids = new Set<string>();
  const challengeDigests = new Set<string>();
  const promptAuditSequencesByAsk = new Map<string, bigint[]>();
  let coveredEvaluationCount = 0;
  let expectedPromptAuditCount = 0;
  for (const rawAction of actions) {
    const principalUid = rawAction.owner_principal_uid as string;
    const method = rawAction.method as string;
    const idempotencyKey = rawAction.idempotency_key as string;
    const workItemUid = rawAction.work_item_uid as string;
    const spaceUid = rawAction.space_uid as string;
    const requestBytes = rawAction.request as SQLiteBlob;
    const request = decodeStoredCanonical(
      StartWorkItemRequestSchema,
      requestBytes,
      "stored Work prompt request is invalid");
    const preWorkItemBytes = rawAction.pre_work_item as SQLiteBlob;
    const preWorkItem = decodeStoredCanonical(
      WorkItemSchema,
      preWorkItemBytes,
      "stored Work prompt WorkItem is invalid");
    const boardAsOfSeq = rawAction.board_as_of_seq as SQLiteBlob;
    const actorParticipantUid =
      rawAction.actor_participant_uid as string;
    const actorParticipant = requireParticipant(database, 
      spaceUid,
      actorParticipantUid);
    const historicalWorkItem = workItemAtBoardSequence(database, 
      spaceUid,
      workItemUid,
      decodeSequence(boardAsOfSeq));
    const actionSha256 = framedSha256(
      "spaces.v1/work-start-prompt-action/1",
      [
        UTF8_ENCODER.encode(principalUid),
        UTF8_ENCODER.encode(method),
        UTF8_ENCODER.encode(idempotencyKey),
        UTF8_ENCODER.encode(workItemUid),
        UTF8_ENCODER.encode(spaceUid),
        rawAction.request_sha256 as SQLiteBlob,
        rawAction.pre_work_item_sha256 as SQLiteBlob,
        boardAsOfSeq,
        UTF8_ENCODER.encode(actorParticipantUid),
        UTF8_ENCODER.encode(
          (rawAction.actor_client_uid as string | null) ?? ""),
      ]);
    const overlap = database.query(
      `SELECT
         EXISTS(
           SELECT 1 FROM idempotency_results
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
         ) AS success,
         EXISTS(
           SELECT 1 FROM work_start_denials
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
         ) AS denial,
         EXISTS(
           SELECT 1 FROM work_start_eligibility
           WHERE method = ? AND idempotency_key = ?
             AND evidence_version = 3
             AND prompt_action_sha256 = ?
         ) AS prompt_success,
         EXISTS(
           SELECT 1 FROM work_start_denials
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
             AND evidence_version = 2
             AND prompt_action_sha256 = ?
         ) AS prompt_denial,
         EXISTS(
           SELECT 1 FROM work_start_prompt_refusals
           WHERE owner_principal_uid = ? AND method = ?
             AND idempotency_key = ?
         ) AS prompt_refusal`).get(
      principalUid,
      method,
      idempotencyKey,
      principalUid,
      method,
      idempotencyKey,
      method,
      idempotencyKey,
      actionSha256,
      principalUid,
      method,
      idempotencyKey,
      actionSha256,
      principalUid,
      method,
      idempotencyKey) as {
      success: number;
      denial: number;
      prompt_success: number;
      prompt_denial: number;
      prompt_refusal: number;
    };
    if (
      request.workItemUid !== workItemUid ||
      request.idempotencyKey !== idempotencyKey ||
      request.expectedRevisionCount !== preWorkItem.revisionCount ||
      method !== `spaces.v1.WorkService/StartWorkItem/${workItemUid}` ||
      preWorkItem.workItemUid !== workItemUid ||
      preWorkItem.spaceUid !== spaceUid ||
      preWorkItem.state !== WorkItemState.ACTIVE ||
      historicalWorkItem === undefined ||
      !equals(WorkItemSchema, historicalWorkItem, preWorkItem) ||
      actorParticipant.principalUid !== principalUid ||
      !bytesEqual(
        rawAction.request_sha256 as SQLiteBlob,
        sha256(requestBytes)) ||
      !bytesEqual(
        rawAction.pre_work_item_sha256 as SQLiteBlob,
        sha256(preWorkItemBytes)) ||
      !bytesEqual(rawAction.action_sha256 as SQLiteBlob, actionSha256) ||
      overlap.success !== overlap.prompt_success ||
      overlap.denial !== overlap.prompt_denial ||
      overlap.prompt_success + overlap.prompt_denial +
          overlap.prompt_refusal > 1
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt action is invalid");
    }
    const stages = database.query(
      `SELECT evaluation_index, ordinal, subject_kind, ask_uid,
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
       FROM work_start_prompt_evaluations
       WHERE owner_principal_uid = ? AND method = ? AND idempotency_key = ?
         AND evaluation_index = 1
       ORDER BY ordinal`).all(principalUid, method, idempotencyKey) as Array<
      Record<string, SQLiteBlob | string | number | null>
    >;
    if (
      stages.length < 1 ||
      stages.length > 2 ||
      stages.some((stage, index) =>
        stage.evaluation_index !== 1 ||
        stage.once_authorization_sha256 !== null ||
        stage.ordinal !== index + 1 ||
        stage.subject_kind !== index + 1
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt stage order is invalid");
    }
    coveredEvaluationCount += stages.length;
    let decisiveAskUid: string | undefined;
    let common:
      | {
        evaluatedAt: MessageShape<typeof TimestampSchema>;
        evaluatedAtBytes: SQLiteBlob;
        grantAuditAsOfSeq: SQLiteBlob;
        grantSetSha256: SQLiteBlob;
        hostUid: string;
        headSeq: number;
        headDigest: SQLiteBlob;
      }
      | undefined;
    for (const [index, rawStage] of stages.entries()) {
      const contextBytes = rawStage.context as SQLiteBlob;
      const responseBytes = rawStage.response as SQLiteBlob;
      const context = decodeStoredCanonical(
        EvaluateGrantRequestSchema,
        contextBytes,
        "stored Work prompt context is invalid");
      const response = decodeStoredCanonical(
        EvaluateGrantResponseSchema,
        responseBytes,
        "stored Work prompt response is invalid");
      const evaluatedAtBytes = rawStage.evaluated_at as SQLiteBlob;
      const evaluatedAt = decodeStoredCanonical(
        TimestampSchema,
        evaluatedAtBytes,
        "stored Work prompt time is invalid");
      const grantAuditAsOfSeq =
        rawStage.grant_audit_as_of_seq as SQLiteBlob;
      const historicalGrants =
        grantSetAtAuditSequenceInsideTransaction(database, 
          decodeSequence(grantAuditAsOfSeq));
      const hostUid =
        rawStage.principal_authorization_host_uid as string;
      const headSeq =
        rawStage.principal_authorization_as_of_seq as number;
      const headDigest =
        rawStage.principal_authorization_as_of_digest as SQLiteBlob;
      const headRow = database.query(
        `SELECT host_uid, row_digest_sha256
         FROM principal_authorization_mirror_changes WHERE seq = ?`).get(headSeq) as {
        host_uid: string;
        row_digest_sha256: SQLiteBlob;
      } | null;
      const subject =
        principalAuthorizationSnapshotAtInsideTransaction(database, 
          context.principalUid,
          headSeq);
      const sourceSeq =
        rawStage.subject_principal_source_seq as number;
      const sourceDigest =
        rawStage.subject_principal_source_digest as SQLiteBlob;
      const replay = subject === undefined
        ? undefined
        : evaluateGrant({
          ...authority,
          principalActive: subject.principal.disabledAt === undefined,
          grants: historicalGrants.grants,
          context,
          evaluatedAtUnixNanos: timestampScalar(
            evaluatedAt,
            "stored Work prompt time"),
        });
      const prompted = rawStage.ask_uid !== null;
      const expectedContext = index === 0
        ? {
          principalUid,
          participantUid: actorParticipantUid,
        }
        : {
          principalUid: preWorkItem.executionPrincipalUid,
          participantUid: preWorkItem.executionParticipantUid,
        };
      if (
        context.principalUid !== expectedContext.principalUid ||
        context.participantUid !== expectedContext.participantUid ||
        context.capability !== "profile.work/1" ||
        context.level !== GrantLevel.EXECUTE ||
        context.spaceUid !== spaceUid ||
        context.terminalUid !== undefined ||
        context.path !== undefined ||
        !bytesEqual(
          rawStage.context_sha256 as SQLiteBlob,
          sha256(contextBytes)) ||
        !bytesEqual(
          rawStage.response_sha256 as SQLiteBlob,
          sha256(responseBytes)) ||
        !bytesEqual(
          rawStage.evaluator_revision_sha256 as SQLiteBlob,
          evaluatorRevision) ||
        !bytesEqual(
          rawStage.grant_set_sha256 as SQLiteBlob,
          historicalGrants.digestSha256) ||
        headRow === null ||
        headRow.host_uid !== hostUid ||
        !bytesEqual(headRow.row_digest_sha256, headDigest) ||
        subject === undefined ||
        subject.sourceSeq !== sourceSeq ||
        !bytesEqual(subject.sourceDigestSha256, sourceDigest) ||
        replay === undefined ||
        !equals(
          EvaluateGrantResponseSchema,
          response,
          replay.response) ||
        (
          prompted
            ? response.decision !== GrantDecision.PROMPT
            : index !== 0 ||
              response.decision !== GrantDecision.ALLOW ||
              rawStage.evaluation_audit_seq !== null ||
              rawStage.denial !== null ||
              rawStage.denial_sha256 !== null ||
              rawStage.error !== null ||
              rawStage.error_sha256 !== null
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt evaluation is invalid");
      }
      if (common === undefined) {
        common = {
          evaluatedAt,
          evaluatedAtBytes,
          grantAuditAsOfSeq,
          grantSetSha256: rawStage.grant_set_sha256 as SQLiteBlob,
          hostUid,
          headSeq,
          headDigest,
        };
      } else if (
        !bytesEqual(common.evaluatedAtBytes, evaluatedAtBytes) ||
        !bytesEqual(common.grantAuditAsOfSeq, grantAuditAsOfSeq) ||
        !bytesEqual(
          common.grantSetSha256,
          rawStage.grant_set_sha256 as SQLiteBlob) ||
        common.hostUid !== hostUid ||
        common.headSeq !== headSeq ||
        !bytesEqual(common.headDigest, headDigest)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt stages do not share one snapshot");
      }
      if (!prompted) continue;
      expectedPromptAuditCount += 1;
      decisiveAskUid = rawStage.ask_uid as string;
      const denialBytes = rawStage.denial as SQLiteBlob;
      const errorBytes = rawStage.error as SQLiteBlob;
      const expectedDenial = create(GrantDenialSchema, {
        capability: context.capability,
        requestedLevel: context.level,
        decision: GrantDecision.PROMPT,
        askUid: decisiveAskUid,
      });
      const expectedError = create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED,
        message: "grant approval required",
        retryable: true,
        details: [anyPack(GrantDenialSchema, expectedDenial)],
      });
      const auditSeq =
        rawStage.evaluation_audit_seq as SQLiteBlob;
      const auditRow = database.query(
        `SELECT envelope, actor_principal_uid
         FROM grant_audit_records WHERE seq = ?`).get(auditSeq) as {
        envelope: SQLiteBlob;
        actor_principal_uid: string | null;
      } | null;
      const audit = auditRow === null
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          auditRow.envelope,
          "stored Work prompt audit is invalid");
      const promptedEvent =
        audit?.event.case === "grantAudit" &&
          audit.event.value.kind.case === "evaluationPrompted"
          ? audit.event.value.kind.value
          : undefined;
      const evaluationSha256 = framedSha256(
        "spaces.v1/work-start-prompt-evaluation/1",
        [
          actionSha256,
          Uint8Array.of(index + 1),
          Uint8Array.of(index + 1),
          rawStage.context_sha256 as SQLiteBlob,
          rawStage.response_sha256 as SQLiteBlob,
          evaluatedAtBytes,
          evaluatorRevision,
          grantAuditAsOfSeq,
          rawStage.grant_set_sha256 as SQLiteBlob,
          UTF8_ENCODER.encode(hostUid),
          encodeSequence(BigInt(headSeq)),
          headDigest,
          encodeSequence(BigInt(sourceSeq)),
          sourceDigest,
          UTF8_ENCODER.encode(decisiveAskUid),
          auditSeq,
          rawStage.denial_sha256 as SQLiteBlob,
          rawStage.error_sha256 as SQLiteBlob,
        ]);
      if (
        !equals(
          GrantDenialSchema,
          decodeStoredCanonical(
            GrantDenialSchema,
            denialBytes,
            "stored Work prompt denial is invalid"),
          expectedDenial) ||
        !equals(
          ErrorSchema,
          decodeStoredCanonical(
            ErrorSchema,
            errorBytes,
            "stored Work prompt Error is invalid"),
          expectedError) ||
        !bytesEqual(
          rawStage.denial_sha256 as SQLiteBlob,
          sha256(denialBytes)) ||
        !bytesEqual(
          rawStage.error_sha256 as SQLiteBlob,
          sha256(errorBytes)) ||
        !bytesEqual(
          rawStage.evaluation_sha256 as SQLiteBlob,
          evaluationSha256) ||
        audit === undefined ||
        audit.stream?.kind !== StreamKind.GRANT_AUDIT ||
        audit.stream.scopeUid !== hostUid ||
        audit.seq !== decodeSequence(auditSeq) ||
        decodeSequence(auditSeq) !==
          decodeSequence(grantAuditAsOfSeq) + 1n ||
        audit.participantUid !== actorParticipantUid ||
        auditRow?.actor_principal_uid !== principalUid ||
        !equals(TimestampSchema, audit.emittedAt!, evaluatedAt) ||
        promptedEvent?.askUid !== decisiveAskUid ||
        promptedEvent.context === undefined ||
        !equals(EvaluateGrantRequestSchema, promptedEvent.context, context)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt replay or audit is invalid");
      }
      coveredPromptAudits.add(Buffer.from(auditSeq).toString("hex"));
      const auditSequences =
        promptAuditSequencesByAsk.get(decisiveAskUid) ?? [];
      auditSequences.push(decodeSequence(auditSeq));
      promptAuditSequencesByAsk.set(decisiveAskUid, auditSequences);
    }
    if (
      decisiveAskUid === undefined ||
      common === undefined ||
      (stages.length === 1 && stages[0]!.ask_uid === null) ||
      (stages.length === 2 &&
        (stages[0]!.ask_uid !== null || stages[1]!.ask_uid === null))
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt decisive stage is invalid");
    }
    const promptRow = database.query(
      `SELECT space_uid, thread_uid, asking_participant_uid,
              context, context_sha256, principal_uid,
              natural_participant_uid, capability, level,
              natural_space_uid, natural_terminal_uid, natural_path,
              prompt_key_sha256, raised_space_seq,
              initial_evaluation_audit_seq, policy_revision_sha256,
              resolved_space_seq, resolved_grant_audit_seq,
              identity_sha256
       FROM grant_prompt_asks WHERE ask_uid = ?`).get(decisiveAskUid) as
      Record<string, SQLiteBlob | string | number | null> | null;
    const ask = readRequired(database, 
      "asks",
      "ask_uid",
      decisiveAskUid,
      AskSchema);
    const grantApproval =
      ask.detail.case === "approval" &&
        ask.detail.value.approval.case === "grant"
        ? ask.detail.value.approval.value
        : undefined;
    const decisiveStage = stages.at(-1)!;
    const decisiveContextBytes = decisiveStage.context as SQLiteBlob;
    const decisiveContext = decodeStoredCanonical(
      EvaluateGrantRequestSchema,
      decisiveContextBytes,
      "stored Work prompt decisive context is invalid");
    const contextSha256 = sha256(decisiveContextBytes);
    const promptKeySha256 = workGrantPromptKeySha256(
      decisiveContext,
      contextSha256);
    const capabilityPolicy = policy.capabilities.find(
      (entry) => entry.capability === decisiveContext.capability);
    const raisedSeq = promptRow?.raised_space_seq as SQLiteBlob | undefined;
    const raisedRow = raisedSeq === undefined
      ? null
      : database.query(
        "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq = ?").get(spaceUid, raisedSeq) as { envelope: SQLiteBlob } | null;
    const raisedEnvelope = raisedRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        raisedRow.envelope,
        "stored Work prompt AskRaised envelope is invalid");
    const raisedAsk =
      raisedEnvelope?.event.case === "ledger" &&
        raisedEnvelope.event.value.event.case === "askRaised"
        ? raisedEnvelope.event.value.event.value.ask
        : undefined;
    const initialAuditSeq =
      promptRow?.initial_evaluation_audit_seq as SQLiteBlob | undefined;
    const isInitialAction =
      initialAuditSeq !== undefined &&
      bytesEqual(
        decisiveStage.evaluation_audit_seq as SQLiteBlob,
        initialAuditSeq);
    const identitySha256 =
      promptRow === null || raisedSeq === undefined ||
        initialAuditSeq === undefined
        ? undefined
        : framedSha256(
          "spaces.v1/grant-prompt-ask/1",
          [
            UTF8_ENCODER.encode(ask.askUid),
            UTF8_ENCODER.encode(ask.spaceUid),
            UTF8_ENCODER.encode(ask.threadUid),
            UTF8_ENCODER.encode(ask.askingParticipantUid),
            contextSha256,
            promptKeySha256,
            raisedSeq,
            initialAuditSeq,
            policy.revisionSha256,
            sha256(canonicalProtoBytes(AskSchema, raisedAsk ?? ask)),
          ]);
    const challengeDigest = grantApproval === undefined
      ? ""
      : Buffer.from(sha256(grantApproval.challengeNonce)).toString("hex");
    if (
      promptRow === null ||
      capabilityPolicy === undefined ||
      promptRow.space_uid !== spaceUid ||
      (
        isInitialAction &&
        (
          promptRow.thread_uid !== preWorkItem.threadUid ||
          promptRow.asking_participant_uid !==
            preWorkItem.targetParticipantUids[0]
        )
      ) ||
      !bytesEqual(promptRow.context as SQLiteBlob, decisiveContextBytes) ||
      !bytesEqual(promptRow.context_sha256 as SQLiteBlob, contextSha256) ||
      promptRow.principal_uid !== decisiveContext.principalUid ||
      promptRow.natural_participant_uid !==
        (decisiveContext.participantUid ?? "") ||
      promptRow.capability !== decisiveContext.capability ||
      promptRow.level !== decisiveContext.level ||
      promptRow.natural_space_uid !== (decisiveContext.spaceUid ?? "") ||
      promptRow.natural_terminal_uid !==
        (decisiveContext.terminalUid ?? "") ||
      promptRow.natural_path !== (decisiveContext.path ?? "") ||
      !bytesEqual(
        promptRow.prompt_key_sha256 as SQLiteBlob,
        promptKeySha256) ||
      !bytesEqual(
        promptRow.policy_revision_sha256 as SQLiteBlob,
        policy.revisionSha256) ||
      (
        ask.state === AskState.PENDING
          ? promptRow.resolved_space_seq !== null ||
            promptRow.resolved_grant_audit_seq !== null
          : promptRow.resolved_space_seq === null ||
            promptRow.resolved_grant_audit_seq === null
      ) ||
      identitySha256 === undefined ||
      !bytesEqual(
        promptRow.identity_sha256 as SQLiteBlob,
        identitySha256) ||
      ask.spaceUid !== spaceUid ||
      (
        isInitialAction &&
        (
          ask.threadUid !== preWorkItem.threadUid ||
          ask.askingParticipantUid !==
            preWorkItem.targetParticipantUids[0]
        )
      ) ||
      ask.kind !== AskKind.APPROVAL ||
      (
        ask.state === AskState.PENDING
          ? ask.resolution !== undefined
          : (
            ask.state !== AskState.ANSWERED &&
            ask.state !== AskState.EXPIRED
          ) || ask.resolution === undefined
      ) ||
      ask.prompt !== capabilityPolicy.description ||
      ask.options.length !== workGrantPromptOptions().length ||
      ask.options.some((option, index) =>
        !equals(
          AskOptionSchema,
          option,
          workGrantPromptOptions()[index]!)
      ) ||
      ask.allowsFreeText ||
      ask.defaultOptionKey !== undefined ||
      ask.timeoutMs !== BigInt(capabilityPolicy.timeoutMs) ||
      ask.expiryBehavior !== AskExpiryBehavior.FAIL ||
      ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
      ask.createdAt === undefined ||
      (
        isInitialAction &&
        !equals(TimestampSchema, ask.createdAt, common.evaluatedAt)
      ) ||
      ask.expiresAt === undefined ||
      timestampScalar(ask.expiresAt, "stored Work prompt expiry") !==
        timestampScalar(ask.createdAt, "stored Work prompt creation") +
          BigInt(capabilityPolicy.timeoutMs) * 1_000_000n ||
      grantApproval === undefined ||
      grantApproval.capabilityDescription !== capabilityPolicy.description ||
      grantApproval.context === undefined ||
      !equals(
        EvaluateGrantRequestSchema,
        grantApproval.context,
        decisiveContext) ||
      grantApproval.challengeNonce.byteLength !== 32 ||
      grantApproval.challengeNonce.every((byte) => byte === 0) ||
      (
        !coveredAskUids.has(decisiveAskUid) &&
        challengeDigests.has(challengeDigest)
      ) ||
      raisedEnvelope === undefined ||
      raisedEnvelope.stream?.kind !== StreamKind.SPACE_LEDGER ||
      raisedEnvelope.stream.scopeUid !== spaceUid ||
      raisedEnvelope.seq !== decodeSequence(raisedSeq!) ||
      raisedEnvelope.participantUid !== ask.askingParticipantUid ||
      (
        isInitialAction &&
        !equals(
          TimestampSchema,
          raisedEnvelope.emittedAt!,
          common.evaluatedAt)
      ) ||
      raisedAsk === undefined ||
      !equals(
        AskSchema,
        raisedAsk,
        grantPromptRaisedAsk(ask)) ||
      ask.raisedSeq !== decodeSequence(raisedSeq!)
    ) {
      throw new DurableLedgerInvariantError(
        "stored pending Grant prompt is invalid");
    }
    if (!coveredAskUids.has(decisiveAskUid)) {
      challengeDigests.add(challengeDigest);
      coveredAskUids.add(decisiveAskUid);
    }
  }
  for (
    const row of database.query(
      `SELECT prompt.ask_uid, prompt.initial_evaluation_audit_seq
       FROM grant_prompt_asks AS prompt
       JOIN work_start_prompt_evaluations AS evaluation
         ON evaluation.evaluation_audit_seq =
            prompt.initial_evaluation_audit_seq
       WHERE evaluation.evaluation_index = 1
       ORDER BY prompt.ask_uid`).all() as Array<{
      ask_uid: string;
      initial_evaluation_audit_seq: SQLiteBlob;
    }>
  ) {
    const initialAuditSequence = decodeSequence(
      row.initial_evaluation_audit_seq);
    const auditSequences = promptAuditSequencesByAsk.get(row.ask_uid);
    if (
      auditSequences === undefined ||
      !auditSequences.includes(initialAuditSequence) ||
      auditSequences.reduce(
          (minimum, value) => value < minimum ? value : minimum) !== initialAuditSequence
    ) {
      throw new DurableLedgerInvariantError(
        "stored pending Grant prompt is invalid");
    }
  }
  if (
    coveredAskUids.size !== promptCount ||
    coveredEvaluationCount !== evaluationCount ||
    coveredPromptAudits.size !== expectedPromptAuditCount
  ) {
    throw new DurableLedgerInvariantError(
      "pending Work prompt reverse coverage is invalid");
  }
  const persistedPromptAudits = new Set<string>();
  for (
    const row of database.query(
      "SELECT seq, envelope FROM grant_audit_records ORDER BY seq").all() as Array<{ seq: SQLiteBlob; envelope: SQLiteBlob }>
  ) {
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Grant audit envelope is invalid");
    requireGrantAuditEventFrameCapacity(grantAuditEventMaxFrameBytes, envelope);
    if (
      envelope.event.case === "grantAudit" &&
      envelope.event.value.kind.case === "evaluationPrompted"
    ) {
      persistedPromptAudits.add(Buffer.from(row.seq).toString("hex"));
    }
  }
  if (
    [...coveredPromptAudits].some(
      (sequence) => !persistedPromptAudits.has(sequence))
  ) {
    throw new DurableLedgerInvariantError(
      "Work prompt audit reverse coverage is invalid");
  }
}

export function validateWorkStartDenialsInsideTransaction(
  database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined): void {
  for (
    const [name, expected] of [
      [
        "work_start_denials_update",
        canonicalSql(
          `CREATE TRIGGER work_start_denials_update
           BEFORE UPDATE ON work_start_denials BEGIN
             SELECT RAISE(ABORT, 'Work Start denial is immutable');
           END`),
      ],
      [
        "work_start_denials_delete",
        canonicalSql(
          `CREATE TRIGGER work_start_denials_delete
           BEFORE DELETE ON work_start_denials BEGIN
             SELECT RAISE(ABORT, 'Work Start denial is append-only');
           END`),
      ],
      [
        "work_start_denials_v59_insert",
        canonicalSql(
          `CREATE TRIGGER work_start_denials_v59_insert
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
           END`),
      ],
    ] as const
  ) {
    const trigger = database.query(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string } | null;
    if (
      trigger === null ||
      canonicalSql(trigger.sql) !== expected
    ) {
      throw new DurableLedgerInvariantError(
        "Work Start denial trigger is invalid");
    }
  }
  const rows = database.query(
    `SELECT principal_uid, method, idempotency_key,
            work_item_uid, space_uid,
            request, request_sha256,
            pre_work_item, pre_work_item_sha256, board_as_of_seq,
            actor_context, actor_context_sha256,
            actor_response, actor_response_sha256,
            execution_context, execution_context_sha256,
            execution_response, execution_response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, grant_set_sha256,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            actor_principal_source_seq, actor_principal_source_digest,
            execution_principal_source_seq,
            execution_principal_source_digest,
            denied_subject_kind,
            denial, denial_sha256, error, error_sha256,
            denial_audit_seq, evidence_version,
            prompt_action_sha256,
            actor_once_authorization_sha256,
            execution_once_authorization_sha256,
            row_sha256
     FROM work_start_denials
     ORDER BY principal_uid, method, idempotency_key`).all() as Array<
    Record<string, SQLiteBlob | string | number | null>
  >;
  if (rows.length === 0) return;
  const authority = grantEvaluatorAuthority;
  const revision = grantEvaluatorAuthorityRevisionSha256;
  if (authority === undefined || revision === undefined) {
    throw new DurableLedgerInvariantError(
      "stored Work Start denials require evaluator authority");
  }
  const grantAuditHighWater = grantAuditSequenceInsideTransaction(database);
  for (const raw of rows) {
    const principalUid = raw.principal_uid as string;
    const method = raw.method as string;
    const idempotencyKey = raw.idempotency_key as string;
    const workItemUid = raw.work_item_uid as string;
    const spaceUid = raw.space_uid as string;
    const requestBytes = raw.request as SQLiteBlob;
    const preWorkItemBytes = raw.pre_work_item as SQLiteBlob;
    const boardAsOfSeq = raw.board_as_of_seq as SQLiteBlob;
    const actorContextBytes = raw.actor_context as SQLiteBlob;
    const actorResponseBytes = raw.actor_response as SQLiteBlob;
    const executionContextBytes =
      raw.execution_context as SQLiteBlob | null;
    const executionResponseBytes =
      raw.execution_response as SQLiteBlob | null;
    const evaluatedAtBytes = raw.evaluated_at as SQLiteBlob;
    const evaluatorRevisionSha256 =
      raw.evaluator_revision_sha256 as SQLiteBlob;
    const grantAuditAsOfSeq = raw.grant_audit_as_of_seq as SQLiteBlob;
    const grantSetSha256 = raw.grant_set_sha256 as SQLiteBlob;
    const principalAuthorizationHostUid =
      raw.principal_authorization_host_uid as string;
    const principalAuthorizationAsOfSeq =
      raw.principal_authorization_as_of_seq as number;
    const principalAuthorizationAsOfDigest =
      raw.principal_authorization_as_of_digest as SQLiteBlob;
    const actorPrincipalSourceSeq =
      raw.actor_principal_source_seq as number;
    const actorPrincipalSourceDigest =
      raw.actor_principal_source_digest as SQLiteBlob;
    const executionPrincipalSourceSeq =
      raw.execution_principal_source_seq as number | null;
    const executionPrincipalSourceDigest =
      raw.execution_principal_source_digest as SQLiteBlob | null;
    const deniedSubjectKind = raw.denied_subject_kind as number;
    const denialBytes = raw.denial as SQLiteBlob;
    const errorBytes = raw.error as SQLiteBlob;
    const denialAuditSeq = raw.denial_audit_seq as SQLiteBlob;
    const evidenceVersion = raw.evidence_version as number;
    const promptActionSha256 =
      raw.prompt_action_sha256 as SQLiteBlob | null;
    const actorOnceAuthorizationSha256 =
      raw.actor_once_authorization_sha256 as SQLiteBlob | null;
    const executionOnceAuthorizationSha256 =
      raw.execution_once_authorization_sha256 as SQLiteBlob | null;
    const promptAware = evidenceVersion === 2;
    const start = decodeStoredCanonical(
      StartWorkItemRequestSchema,
      requestBytes,
      "stored Work Start denial request is invalid");
    const preWorkItem = decodeStoredCanonical(
      WorkItemSchema,
      preWorkItemBytes,
      "stored Work Start denial WorkItem is invalid");
    const actorContext = decodeStoredCanonical(
      EvaluateGrantRequestSchema,
      actorContextBytes,
      "stored Work Start denial actor context is invalid");
    const actorResponse = decodeStoredCanonical(
      EvaluateGrantResponseSchema,
      actorResponseBytes,
      "stored Work Start denial actor response is invalid");
    const executionContext = executionContextBytes === null
      ? undefined
      : decodeStoredCanonical(
        EvaluateGrantRequestSchema,
        executionContextBytes,
        "stored Work Start denial execution context is invalid");
    const executionResponse = executionResponseBytes === null
      ? undefined
      : decodeStoredCanonical(
        EvaluateGrantResponseSchema,
        executionResponseBytes,
        "stored Work Start denial execution response is invalid");
    const actorParticipant = actorContext.participantUid === undefined
      ? undefined
      : requireParticipant(database, 
        spaceUid,
        actorContext.participantUid);
    const executionParticipant =
      executionContext?.participantUid === undefined
        ? undefined
        : requireParticipant(database, 
          spaceUid,
          executionContext.participantUid);
    const evaluatedAt = decodeStoredCanonical(
      TimestampSchema,
      evaluatedAtBytes,
      "stored Work Start denial time is invalid");
    const evaluatedAtUnixNanos = timestampScalar(
      evaluatedAt,
      "stored Work Start denial time");
    const denial = decodeStoredCanonical(
      GrantDenialSchema,
      denialBytes,
      "stored Work Start GrantDenial is invalid");
    const error = decodeStoredCanonical(
      ErrorSchema,
      errorBytes,
      "stored Work Start denial Error is invalid");
    const grantAuditSequence = decodeSequence(grantAuditAsOfSeq);
    const boardSequence = decodeSequence(boardAsOfSeq);
    const denialAuditSequence = decodeSequence(denialAuditSeq);
    const historicalGrantSet =
      grantSetAtAuditSequenceInsideTransaction(database, grantAuditSequence);
    const historicalPreWorkItem = workItemAtBoardSequence(database, 
      spaceUid,
      workItemUid,
      boardSequence);
    const headRow = database.query(
      `SELECT host_uid, row_digest_sha256
       FROM principal_authorization_mirror_changes WHERE seq = ?`).get(principalAuthorizationAsOfSeq) as {
      host_uid: string;
      row_digest_sha256: SQLiteBlob;
    } | null;
    const actorPrincipal =
      principalAuthorizationSnapshotAtInsideTransaction(database, 
        actorContext.principalUid,
        principalAuthorizationAsOfSeq);
    const executionPrincipal = executionContext === undefined
      ? undefined
      : principalAuthorizationSnapshotAtInsideTransaction(database, 
        executionContext.principalUid,
        principalAuthorizationAsOfSeq);
    const actorEvaluation = actorPrincipal === undefined
      ? undefined
      : evaluateGrant({
        ...authority,
        principalActive:
          actorPrincipal.principal.disabledAt === undefined,
        grants: historicalGrantSet.grants,
        context: actorContext,
        evaluatedAtUnixNanos,
      });
    const executionEvaluation =
      executionContext === undefined || executionPrincipal === undefined
        ? undefined
        : evaluateGrant({
          ...authority,
          principalActive:
            executionPrincipal.principal.disabledAt === undefined,
          grants: historicalGrantSet.grants,
          context: executionContext,
          evaluatedAtUnixNanos,
        });
    const decisiveContext = deniedSubjectKind === 1
      ? actorContext
      : executionContext;
    const decisiveResponse = deniedSubjectKind === 1
      ? actorResponse
      : executionResponse;
    const expectedDenial = decisiveContext === undefined ||
        decisiveResponse === undefined
      ? undefined
      : create(GrantDenialSchema, {
        capability: decisiveContext.capability,
        requestedLevel: decisiveContext.level,
        decision: GrantDecision.DENY,
        denyCause: decisiveResponse.denyCause,
      });
    const expectedError = expectedDenial === undefined
      ? undefined
      : create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED,
        message: "grant denied",
        retryable: false,
        details: [anyPack(GrantDenialSchema, expectedDenial)],
      });
    const auditRow = database.query(
      `SELECT envelope, actor_principal_uid
       FROM grant_audit_records WHERE seq = ?`).get(denialAuditSeq) as {
      envelope: SQLiteBlob;
      actor_principal_uid: string | null;
    } | null;
    const auditEnvelope = auditRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        auditRow.envelope,
        "stored Work Start denial audit envelope is invalid");
    const auditEvent =
      auditEnvelope?.event.case === "grantAudit" &&
        auditEnvelope.event.value.kind.case === "evaluationDenied"
        ? auditEnvelope.event.value.kind.value
        : undefined;
    const success = database.query(
      `SELECT 1 FROM idempotency_results
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(principalUid, method, idempotencyKey);
    const expectedRowSha256 = framedSha256(
      promptAware
        ? "spaces.v1/work-start-denial-row/v2"
        : "spaces.v1/work-start-denial-row/v1",
      [
        ...(promptAware ? [Uint8Array.of(2)] : []),
        UTF8_ENCODER.encode(principalUid),
        UTF8_ENCODER.encode(method),
        UTF8_ENCODER.encode(idempotencyKey),
        UTF8_ENCODER.encode(workItemUid),
        UTF8_ENCODER.encode(spaceUid),
        raw.request_sha256 as SQLiteBlob,
        raw.pre_work_item_sha256 as SQLiteBlob,
        boardAsOfSeq,
        raw.actor_context_sha256 as SQLiteBlob,
        raw.actor_response_sha256 as SQLiteBlob,
        (raw.execution_context_sha256 as SQLiteBlob | null) ??
          new Uint8Array(),
        (raw.execution_response_sha256 as SQLiteBlob | null) ??
          new Uint8Array(),
        evaluatedAtBytes,
        evaluatorRevisionSha256,
        grantAuditAsOfSeq,
        grantSetSha256,
        UTF8_ENCODER.encode(principalAuthorizationHostUid),
        encodeSequence(BigInt(principalAuthorizationAsOfSeq)),
        principalAuthorizationAsOfDigest,
        encodeSequence(BigInt(actorPrincipalSourceSeq)),
        actorPrincipalSourceDigest,
        executionPrincipalSourceSeq === null
          ? ZERO_SEQUENCE
          : encodeSequence(BigInt(executionPrincipalSourceSeq)),
        executionPrincipalSourceDigest ?? new Uint8Array(),
        Uint8Array.of(deniedSubjectKind),
        raw.denial_sha256 as SQLiteBlob,
        raw.error_sha256 as SQLiteBlob,
        denialAuditSeq,
        ...(promptAware
          ? [
            promptActionSha256!,
            actorOnceAuthorizationSha256 ?? new Uint8Array(),
            executionOnceAuthorizationSha256 ?? new Uint8Array(),
          ]
          : []),
      ]);
    const promptAction = promptAware
      ? database.query(
        `SELECT action_sha256 FROM work_start_prompt_actions
         WHERE owner_principal_uid = ? AND method = ?
           AND idempotency_key = ?`).get(principalUid, method, idempotencyKey) as {
        action_sha256: SQLiteBlob;
      } | null
      : null;
    const retiredAuthorizations = promptAware
      ? database.query(
        `SELECT authorization_sha256, retired_terminal_kind,
                retired_terminal_sha256
         FROM grant_once_authorizations
         WHERE owner_principal_uid = ? AND owner_method = ?
           AND owner_idempotency_key = ?`).all(principalUid, method, idempotencyKey) as Array<{
        authorization_sha256: SQLiteBlob;
        retired_terminal_kind: number | null;
        retired_terminal_sha256: SQLiteBlob | null;
      }>
      : [];
    if (
      start.workItemUid !== workItemUid ||
      (evidenceVersion !== 1 && evidenceVersion !== 2) ||
      (promptAware
        ? promptActionSha256 === null ||
          promptAction === null ||
          !bytesEqual(promptAction.action_sha256, promptActionSha256) ||
          retiredAuthorizations.some((authorization) =>
            authorization.retired_terminal_kind !== 1 ||
            authorization.retired_terminal_sha256 === null ||
            !bytesEqual(
              authorization.retired_terminal_sha256,
              raw.row_sha256 as SQLiteBlob)
          )
        : promptActionSha256 !== null ||
          actorOnceAuthorizationSha256 !== null ||
          executionOnceAuthorizationSha256 !== null) ||
      start.idempotencyKey !== idempotencyKey ||
      start.expectedRevisionCount !== preWorkItem.revisionCount ||
      preWorkItem.workItemUid !== workItemUid ||
      preWorkItem.spaceUid !== spaceUid ||
      method !== `spaces.v1.WorkService/StartWorkItem/${workItemUid}` ||
      actorContext.principalUid !== principalUid ||
      actorContext.participantUid === undefined ||
      actorContext.capability !== "profile.work/1" ||
      actorContext.level !== GrantLevel.EXECUTE ||
      actorContext.spaceUid !== spaceUid ||
      actorContext.terminalUid !== undefined ||
      actorContext.path !== undefined ||
      actorParticipant?.principalUid !== principalUid ||
      !Number.isSafeInteger(principalAuthorizationAsOfSeq) ||
      !Number.isSafeInteger(actorPrincipalSourceSeq) ||
      principalAuthorizationAsOfSeq < 1 ||
      actorPrincipalSourceSeq < 1 ||
      actorPrincipalSourceSeq > principalAuthorizationAsOfSeq ||
      grantAuditSequence > grantAuditHighWater ||
      denialAuditSequence !== grantAuditSequence + 1n ||
      !bytesEqual(grantSetSha256, historicalGrantSet.digestSha256) ||
      headRow === null ||
      headRow.host_uid !== principalAuthorizationHostUid ||
      !bytesEqual(
        headRow.row_digest_sha256,
        principalAuthorizationAsOfDigest) ||
      actorPrincipal === undefined ||
      actorPrincipal.sourceSeq !== actorPrincipalSourceSeq ||
      !bytesEqual(
        actorPrincipal.sourceDigestSha256,
        actorPrincipalSourceDigest) ||
      actorEvaluation === undefined ||
      !equals(
        EvaluateGrantResponseSchema,
        actorResponse,
        actorEvaluation.response) ||
      (
        deniedSubjectKind === 1
          ? actorResponse.decision !== GrantDecision.DENY ||
            executionContext !== undefined ||
            executionResponse !== undefined ||
            executionPrincipalSourceSeq !== null ||
            executionPrincipalSourceDigest !== null
          : deniedSubjectKind !== 2 ||
            (
              actorResponse.decision !== GrantDecision.ALLOW &&
              !(
                promptAware &&
                actorOnceAuthorizationSha256 !== null &&
                actorResponse.decision === GrantDecision.PROMPT
              )
            ) ||
            executionContext === undefined ||
            executionResponse === undefined ||
            executionResponse.decision !== GrantDecision.DENY ||
            executionPrincipal === undefined ||
            executionPrincipalSourceSeq === null ||
            executionPrincipal.sourceSeq !== executionPrincipalSourceSeq ||
            executionPrincipalSourceDigest === null ||
            !bytesEqual(
              executionPrincipal.sourceDigestSha256,
              executionPrincipalSourceDigest) ||
            executionEvaluation === undefined ||
            !equals(
              EvaluateGrantResponseSchema,
              executionResponse,
              executionEvaluation.response) ||
            executionContext.principalUid !==
              preWorkItem.executionPrincipalUid ||
            executionContext.participantUid !==
              preWorkItem.executionParticipantUid ||
            executionContext.capability !== "profile.work/1" ||
            executionContext.level !== GrantLevel.EXECUTE ||
            executionContext.spaceUid !== spaceUid ||
            executionContext.terminalUid !== undefined ||
            executionContext.path !== undefined
            || executionParticipant?.principalUid !==
              executionContext.principalUid
      ) ||
      expectedDenial === undefined ||
      expectedError === undefined ||
      !equals(GrantDenialSchema, denial, expectedDenial) ||
      !equals(ErrorSchema, error, expectedError) ||
      auditEnvelope === undefined ||
      auditEnvelope.stream?.kind !== StreamKind.GRANT_AUDIT ||
      auditEnvelope.stream.scopeUid !== principalAuthorizationHostUid ||
      auditEnvelope.seq !== denialAuditSequence ||
      auditEnvelope.participantUid !== actorContext.participantUid ||
      !equals(TimestampSchema, auditEnvelope.emittedAt!, evaluatedAt) ||
      auditRow?.actor_principal_uid !== principalUid ||
      auditEvent?.context === undefined ||
      !equals(
        EvaluateGrantRequestSchema,
        auditEvent.context,
        decisiveContext!) ||
      auditEvent.denyCause !== decisiveResponse!.denyCause ||
      historicalPreWorkItem === undefined ||
      !equals(
        WorkItemSchema,
        historicalPreWorkItem,
        preWorkItem) ||
      success !== null ||
      !bytesEqual(evaluatorRevisionSha256, revision) ||
      !bytesEqual(raw.request_sha256 as SQLiteBlob, sha256(requestBytes)) ||
      !bytesEqual(
        raw.pre_work_item_sha256 as SQLiteBlob,
        sha256(preWorkItemBytes)) ||
      !bytesEqual(
        raw.actor_context_sha256 as SQLiteBlob,
        sha256(actorContextBytes)) ||
      !bytesEqual(
        raw.actor_response_sha256 as SQLiteBlob,
        sha256(actorResponseBytes)) ||
      (
        executionContextBytes === null
          ? raw.execution_context_sha256 !== null
          : !bytesEqual(
            raw.execution_context_sha256 as SQLiteBlob,
            sha256(executionContextBytes))
      ) ||
      (
        executionResponseBytes === null
          ? raw.execution_response_sha256 !== null
          : !bytesEqual(
            raw.execution_response_sha256 as SQLiteBlob,
            sha256(executionResponseBytes))
      ) ||
      !bytesEqual(raw.denial_sha256 as SQLiteBlob, sha256(denialBytes)) ||
      !bytesEqual(raw.error_sha256 as SQLiteBlob, sha256(errorBytes)) ||
      !bytesEqual(raw.row_sha256 as SQLiteBlob, expectedRowSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work Start denial evidence is invalid");
    }
  }
}

export function validateAdditionalWorkStartPromptEpochsInsideTransaction(
  database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined): void {
  const rows = database.query(
    `SELECT evaluation.*, action.action_sha256
     FROM work_start_prompt_evaluations AS evaluation
     JOIN work_start_prompt_actions AS action
       ON action.owner_principal_uid = evaluation.owner_principal_uid
      AND action.method = evaluation.method
      AND action.idempotency_key = evaluation.idempotency_key
     WHERE evaluation.evaluation_index > 1
     ORDER BY evaluation.owner_principal_uid, evaluation.method,
              evaluation.idempotency_key, evaluation.evaluation_index,
              evaluation.ordinal`).all() as Array<Record<string, SQLiteBlob | string | number | null>>;
  if (rows.length === 0) return;
  const authority = grantEvaluatorAuthority;
  const evaluatorRevision = grantEvaluatorAuthorityRevisionSha256;
  if (authority === undefined || evaluatorRevision === undefined) {
    throw new DurableLedgerInvariantError(
      "Work prompt retry epochs require exact runtime authority");
  }
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = `${row.owner_principal_uid as string}\0${
      row.method as string
    }\0${row.idempotency_key as string}\0${
      row.evaluation_index as number
    }`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const coveredPromptAudits = new Set<string>();
  const actionEpochs = new Map<string, {
    readonly first: (typeof rows)[number];
    maxEvaluationIndex: number;
    readonly terminalEvaluationIndexes: number[];
  }>();
  for (const stages of groups.values()) {
    const first = stages[0]!;
    const evaluationIndex = first.evaluation_index as number;
    const actionKey = `${first.owner_principal_uid as string}\0${
      first.method as string
    }\0${first.idempotency_key as string}`;
    const actionEpoch = actionEpochs.get(actionKey) ?? {
      first,
      maxEvaluationIndex: evaluationIndex,
      terminalEvaluationIndexes: [],
    };
    actionEpoch.maxEvaluationIndex = Math.max(
      actionEpoch.maxEvaluationIndex,
      evaluationIndex);
    actionEpochs.set(actionKey, actionEpoch);
    if (
      stages.length < 1 ||
      stages.length > 2 ||
      stages.some((stage, index) =>
        stage.evaluation_index !== evaluationIndex ||
        stage.ordinal !== index + 1 ||
        stage.subject_kind !== index + 1
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt retry stage order is invalid");
    }
    let promptedCount = 0;
    const terminalDenial = database.query(
      `SELECT denied_subject_kind
       FROM work_start_denials
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
         AND evidence_version = 2
         AND prompt_action_sha256 = ?`).get(
      first.owner_principal_uid as string,
      first.method as string,
      first.idempotency_key as string,
      first.action_sha256 as SQLiteBlob) as { denied_subject_kind: number } | null;
    for (const [index, stage] of stages.entries()) {
      const contextBytes = stage.context as SQLiteBlob;
      const responseBytes = stage.response as SQLiteBlob;
      const evaluatedAtBytes = stage.evaluated_at as SQLiteBlob;
      const context = decodeStoredCanonical(
        EvaluateGrantRequestSchema,
        contextBytes,
        "stored Work prompt retry context is invalid");
      const response = decodeStoredCanonical(
        EvaluateGrantResponseSchema,
        responseBytes,
        "stored Work prompt retry response is invalid");
      const evaluatedAt = decodeStoredCanonical(
        TimestampSchema,
        evaluatedAtBytes,
        "stored Work prompt retry time is invalid");
      const grantAuditAsOfSeq =
        stage.grant_audit_as_of_seq as SQLiteBlob;
      const historicalGrants =
        grantSetAtAuditSequenceInsideTransaction(database, 
          decodeSequence(grantAuditAsOfSeq));
      const headSeq =
        stage.principal_authorization_as_of_seq as number;
      const headDigest =
        stage.principal_authorization_as_of_digest as SQLiteBlob;
      const headRow = database.query(
        `SELECT host_uid, row_digest_sha256
         FROM principal_authorization_mirror_changes WHERE seq = ?`).get(headSeq) as {
        host_uid: string;
        row_digest_sha256: SQLiteBlob;
      } | null;
      const principal =
        principalAuthorizationSnapshotAtInsideTransaction(database, 
          context.principalUid,
          headSeq);
      const replay = principal === undefined
        ? undefined
        : evaluateGrant({
          ...authority,
          principalActive:
            principal.principal.disabledAt === undefined,
          grants: historicalGrants.grants,
          context,
          evaluatedAtUnixNanos: timestampScalar(
            evaluatedAt,
            "stored Work prompt retry time"),
        });
      const askUid = stage.ask_uid as string | null;
      const onceSha256 =
        stage.once_authorization_sha256 as SQLiteBlob | null;
      const denialBytes = stage.denial as SQLiteBlob | null;
      const errorBytes = stage.error as SQLiteBlob | null;
      const auditSeq =
        stage.evaluation_audit_seq as SQLiteBlob | null;
      const evaluationSha256 = framedSha256(
        "spaces.v1/work-start-prompt-evaluation/2",
        [
          stage.action_sha256 as SQLiteBlob,
          encodeSequence(BigInt(evaluationIndex)),
          Uint8Array.of(index + 1),
          Uint8Array.of(index + 1),
          stage.context_sha256 as SQLiteBlob,
          stage.response_sha256 as SQLiteBlob,
          evaluatedAtBytes,
          evaluatorRevision,
          grantAuditAsOfSeq,
          stage.grant_set_sha256 as SQLiteBlob,
          UTF8_ENCODER.encode(
            stage.principal_authorization_host_uid as string),
          encodeSequence(BigInt(headSeq)),
          headDigest,
          encodeSequence(
            BigInt(stage.subject_principal_source_seq as number)),
          stage.subject_principal_source_digest as SQLiteBlob,
          askUid === null
            ? new Uint8Array()
            : UTF8_ENCODER.encode(askUid),
          auditSeq ?? ZERO_SEQUENCE,
          denialBytes === null ? new Uint8Array() : sha256(denialBytes),
          errorBytes === null ? new Uint8Array() : sha256(errorBytes),
          onceSha256 ?? new Uint8Array(),
        ]);
      const authorization = onceSha256 === null
        ? null
        : database.query(
          `SELECT owner_principal_uid, owner_method,
                  owner_idempotency_key, context_sha256, state
           FROM grant_once_authorizations
           WHERE authorization_sha256 = ?`).get(onceSha256) as {
          owner_principal_uid: string;
          owner_method: string;
          owner_idempotency_key: string;
          context_sha256: SQLiteBlob;
          state: number;
        } | null;
      if (
        !bytesEqual(
          stage.context_sha256 as SQLiteBlob,
          sha256(contextBytes)) ||
        !bytesEqual(
          stage.response_sha256 as SQLiteBlob,
          sha256(responseBytes)) ||
        !bytesEqual(
          stage.evaluator_revision_sha256 as SQLiteBlob,
          evaluatorRevision) ||
        !bytesEqual(
          stage.grant_set_sha256 as SQLiteBlob,
          historicalGrants.digestSha256) ||
        headRow === null ||
        headRow.host_uid !==
          stage.principal_authorization_host_uid ||
        !bytesEqual(headRow.row_digest_sha256, headDigest) ||
        principal === undefined ||
        principal.sourceSeq !== stage.subject_principal_source_seq ||
        !bytesEqual(
          principal.sourceDigestSha256,
          stage.subject_principal_source_digest as SQLiteBlob) ||
        replay === undefined ||
        !equals(
          EvaluateGrantResponseSchema,
          response,
          replay.response) ||
        !bytesEqual(
          stage.evaluation_sha256 as SQLiteBlob,
          evaluationSha256) ||
        (
          onceSha256 === null
            ? response.decision !== GrantDecision.ALLOW &&
              !(
                response.decision === GrantDecision.DENY &&
                terminalDenial?.denied_subject_kind ===
                  stage.subject_kind
              ) &&
              askUid === null
            : authorization === null ||
              authorization.owner_principal_uid !==
                stage.owner_principal_uid ||
              authorization.owner_method !== stage.method ||
              authorization.owner_idempotency_key !==
                stage.idempotency_key ||
              !bytesEqual(
                authorization.context_sha256,
                stage.context_sha256 as SQLiteBlob) ||
              ![1, 2, 3].includes(authorization.state) ||
              (
                response.decision !== GrantDecision.PROMPT &&
                response.decision !== GrantDecision.ALLOW &&
                !(
                  response.decision === GrantDecision.DENY &&
                  terminalDenial?.denied_subject_kind ===
                    stage.subject_kind
                )
              )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt retry evaluation is invalid");
      }
      if (askUid === null) {
        if (
          auditSeq !== null ||
          denialBytes !== null ||
          stage.denial_sha256 !== null ||
          errorBytes !== null ||
          stage.error_sha256 !== null
        ) {
          throw new DurableLedgerInvariantError(
            "stored Work prompt retry unaudited stage is invalid");
        }
        continue;
      }
      promptedCount += 1;
      if (
        onceSha256 !== null ||
        response.decision !== GrantDecision.PROMPT ||
        auditSeq === null ||
        denialBytes === null ||
        errorBytes === null ||
        !bytesEqual(
          stage.denial_sha256 as SQLiteBlob,
          sha256(denialBytes)) ||
        !bytesEqual(
          stage.error_sha256 as SQLiteBlob,
          sha256(errorBytes))
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt retry prompted stage is invalid");
      }
      const prompt = database.query(
        `SELECT initial_evaluation_audit_seq
         FROM grant_prompt_asks WHERE ask_uid = ?`).get(askUid) as {
        initial_evaluation_audit_seq: SQLiteBlob;
      } | null;
      const auditRow = database.query(
        `SELECT envelope FROM grant_audit_records WHERE seq = ?`).get(auditSeq) as { envelope: SQLiteBlob } | null;
      const audit = auditRow === null
        ? undefined
        : decodeStoredCanonical(
          EventEnvelopeSchema,
          auditRow.envelope,
          "stored Work prompt retry audit is invalid");
      const event =
        audit?.event.case === "grantAudit" &&
          audit.event.value.kind.case === "evaluationPrompted"
          ? audit.event.value.kind.value
          : undefined;
      if (
        prompt === null ||
        !bytesEqual(prompt.initial_evaluation_audit_seq, auditSeq) ||
        event?.askUid !== askUid ||
        event.context === undefined ||
        !equals(EvaluateGrantRequestSchema, event.context, context)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt retry Ask binding is invalid");
      }
      coveredPromptAudits.add(Buffer.from(auditSeq).toString("hex"));
    }
    if (
      promptedCount > 1 ||
      (
        promptedCount === 1 &&
        stages.at(-1)!.ask_uid === null
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt retry decisive stage is invalid");
    }
    if (promptedCount === 0) {
      actionEpoch.terminalEvaluationIndexes.push(evaluationIndex);
      const success = database.query(
        `SELECT 1 FROM work_start_eligibility
         WHERE method = ? AND idempotency_key = ?
           AND evidence_version = 3
           AND prompt_action_sha256 = ?`).get(
        first.method as string,
        first.idempotency_key as string,
        first.action_sha256 as SQLiteBlob);
      if (success === null && terminalDenial === null) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt retry terminal epoch is orphaned");
      }
    }
  }
  for (const actionEpoch of actionEpochs.values()) {
    const first = actionEpoch.first;
    const success = database.query(
      `SELECT 1 FROM work_start_eligibility
       WHERE method = ? AND idempotency_key = ?
         AND evidence_version = 3
         AND prompt_action_sha256 = ?`).get(
      first.method as string,
      first.idempotency_key as string,
      first.action_sha256 as SQLiteBlob);
    const denial = database.query(
      `SELECT 1 FROM work_start_denials
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?
         AND evidence_version = 2
         AND prompt_action_sha256 = ?`).get(
      first.owner_principal_uid as string,
      first.method as string,
      first.idempotency_key as string,
      first.action_sha256 as SQLiteBlob);
    const refusal = database.query(
      `SELECT evaluation.evaluation_index
       FROM work_start_prompt_refusals AS refusal
       JOIN grant_prompt_asks AS prompt
         ON prompt.ask_uid = refusal.ask_uid
       JOIN work_start_prompt_evaluations AS evaluation
         ON evaluation.evaluation_audit_seq =
            prompt.initial_evaluation_audit_seq
       WHERE refusal.owner_principal_uid = ?
         AND refusal.method = ?
         AND refusal.idempotency_key = ?`).get(
      first.owner_principal_uid as string,
      first.method as string,
      first.idempotency_key as string) as { evaluation_index: number } | null;
    const terminalOutcomeCount =
      Number(success !== null) +
      Number(denial !== null) +
      Number(refusal !== null);
    if (
      terminalOutcomeCount > 1 ||
      (
        success !== null || denial !== null
      ) && (
        actionEpoch.terminalEvaluationIndexes.length !== 1 ||
        actionEpoch.terminalEvaluationIndexes[0] !==
          actionEpoch.maxEvaluationIndex
      ) ||
      refusal !== null && (
        actionEpoch.terminalEvaluationIndexes.length !== 0 ||
        refusal.evaluation_index !== actionEpoch.maxEvaluationIndex
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work prompt retry terminal epoch is not unique and latest");
    }
  }
  const additionalPromptCount = (
    database.query(
      `SELECT COUNT(*) AS count
       FROM grant_prompt_asks AS prompt
       JOIN work_start_prompt_evaluations AS evaluation
         ON evaluation.evaluation_audit_seq =
            prompt.initial_evaluation_audit_seq
       WHERE evaluation.evaluation_index > 1`).get() as { count: number }
  ).count;
  if (coveredPromptAudits.size !== additionalPromptCount) {
    throw new DurableLedgerInvariantError(
      "Work prompt retry reverse coverage is invalid");
  }
}
