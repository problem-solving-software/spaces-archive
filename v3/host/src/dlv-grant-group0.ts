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
  equals,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AnswerCommitMode,
  AskResolutionSchema,
  AskSchema,
  AskState,
  EvaluateGrantResponse_DenyCause,
  GrantDenialSchema,
  GrantDecision,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  grantApprovalSubjectSha256,
} from "./grant-approval.ts";
import {
  bytesEqual,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  grantScopeForEvaluationContext,
  isDurableGrantPromptOutcome,
  sha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  DurableGrantPromptChoice,
  SQLiteBlob,
  UTF8_ENCODER,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";

export function validateResolvedGrantPromptsInsideTransaction(
  database: Database,
): void {
  const rows = database.query(
    `SELECT resolution.*,
            prompt.identity_sha256, prompt.context,
            prompt.context_sha256, prompt.initial_evaluation_audit_seq,
            prompt.resolved_space_seq, prompt.resolved_grant_audit_seq
     FROM grant_prompt_resolutions AS resolution
     JOIN grant_prompt_asks AS prompt ON prompt.ask_uid = resolution.ask_uid
     ORDER BY resolution.ask_uid`,
  ).all() as Array<Record<string, SQLiteBlob | string | number | null>>;
  const terminalPromptCount = (
    database.query(
      `SELECT COUNT(*) AS count FROM grant_prompt_asks
       WHERE resolved_space_seq IS NOT NULL
         AND resolved_grant_audit_seq IS NOT NULL`,
    ).get() as { count: number }
  ).count;
  if (rows.length !== terminalPromptCount) {
    throw new DurableLedgerInvariantError(
      "resolved Grant prompt coverage is incomplete",
    );
  }
  let expectedOnceCount = 0;
  let expectedRefusalCount = 0;
  for (const raw of rows) {
    const askUid = raw.ask_uid as string;
    const outcome = raw.outcome_ref as DurableGrantPromptChoice | "expired";
    const ask = readRequired(database, "asks", "ask_uid", askUid, AskSchema);
    const approval = ask.detail.case === "approval" &&
        ask.detail.value.approval.case === "grant"
      ? ask.detail.value.approval.value
      : undefined;
    const resolvedAtBytes = raw.resolved_at as SQLiteBlob;
    const resolvedAt = decodeStoredCanonical(
      TimestampSchema,
      resolvedAtBytes,
      "stored Grant prompt resolved_at is invalid",
    );
    const answered = outcome !== "expired";
    const expectedState = answered ? AskState.ANSWERED : AskState.EXPIRED;
    const spaceSeq = raw.ask_resolved_space_seq as SQLiteBlob;
    const auditSeq = raw.prompt_resolved_audit_seq as SQLiteBlob;
    const spaceRow = database.query(
      `SELECT envelope FROM space_ledger
       WHERE space_uid = ? AND seq = ?`,
    ).get(ask.spaceUid, spaceSeq) as { envelope: SQLiteBlob } | null;
    const auditRow = database.query(
      `SELECT envelope, actor_principal_uid
       FROM grant_audit_records WHERE seq = ?`,
    ).get(auditSeq) as {
      envelope: SQLiteBlob;
      actor_principal_uid: string | null;
    } | null;
    const spaceEnvelope = spaceRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        spaceRow.envelope,
        "stored Grant prompt AskResolved envelope is invalid",
      );
    const auditEnvelope = auditRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        auditRow.envelope,
        "stored Grant prompt PromptResolved envelope is invalid",
      );
    const resolvedEvent =
      spaceEnvelope?.event.case === "ledger" &&
        spaceEnvelope.event.value.event.case === "askResolved"
        ? spaceEnvelope.event.value.event.value
        : undefined;
    const promptEvent =
      auditEnvelope?.event.case === "grantAudit" &&
        auditEnvelope.event.value.kind.case === "promptResolved"
        ? auditEnvelope.event.value.kind.value
        : undefined;
    const responseBytes = raw.answer_response as SQLiteBlob | null;
    const response = responseBytes === null
      ? undefined
      : decodeStoredCanonical(
        AnswerAskResponseSchema,
        responseBytes,
        "stored Grant AnswerAsk response is invalid",
      );
    const answer = ask.resolution?.outcome.case === "answer"
      ? ask.resolution.outcome.value
      : undefined;
    const expiry = ask.resolution?.outcome.case === "expiry"
      ? ask.resolution.outcome.value
      : undefined;
    const grantUid = raw.grant_uid as string | null;
    const grantAuditSeq = raw.grant_audit_seq as SQLiteBlob | null;
    const grantAuditRow = grantAuditSeq === null
      ? null
      : database.query(
        "SELECT envelope FROM grant_audit_records WHERE seq = ?",
      ).get(grantAuditSeq) as { envelope: SQLiteBlob } | null;
    const grantAuditEnvelope = grantAuditRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        grantAuditRow.envelope,
        "stored Grant prompt lifecycle audit is invalid",
      );
    const auditedGrant =
      grantAuditEnvelope?.event.case === "grantAudit" &&
        (
          grantAuditEnvelope.event.value.kind.case === "grantCreated" ||
          grantAuditEnvelope.event.value.kind.case === "grantUpdated"
        )
        ? grantAuditEnvelope.event.value.kind.value.grant
        : undefined;
    const persistent =
      outcome === "allow_time_window" ||
      outcome === "allow_always" ||
      outcome === "deny_always";
    const proofPresent = raw.authorization_method_ref !== null;
    const subjectSha256 = proofPresent && approval !== undefined
      ? grantApprovalSubjectSha256(
        approval,
        outcome as DurableGrantPromptChoice,
        outcome === "allow_time_window"
          ? raw.effective_valid_for_ms as number
          : undefined,
      )
      : undefined;
    const resolutionSha256 = framedSha256(
      "spaces.v1/grant-prompt-resolution/1",
      [
        UTF8_ENCODER.encode(askUid),
        raw.identity_sha256 as SQLiteBlob,
        UTF8_ENCODER.encode(outcome),
        UTF8_ENCODER.encode(outcome === "allow_time_window"
          ? String(raw.effective_valid_for_ms)
          : ""),
        resolvedAtBytes,
        UTF8_ENCODER.encode(
          (raw.answering_principal_uid as string | null) ?? "",
        ),
        UTF8_ENCODER.encode(
          (raw.answering_participant_uid as string | null) ?? "",
        ),
        UTF8_ENCODER.encode(
          (raw.answering_client_uid as string | null) ?? "",
        ),
        UTF8_ENCODER.encode(
          (raw.answer_idempotency_key as string | null) ?? "",
        ),
        (raw.answer_request_sha256 as SQLiteBlob | null) ??
          new Uint8Array(),
        responseBytes === null ? new Uint8Array() : sha256(responseBytes),
        spaceSeq,
        auditSeq,
        UTF8_ENCODER.encode(grantUid ?? ""),
        grantAuditSeq ?? ZERO_SEQUENCE,
        UTF8_ENCODER.encode(
          (raw.authorization_method_ref as string | null) ?? "",
        ),
        (raw.authorization_assertion_sha256 as SQLiteBlob | null) ??
          new Uint8Array(),
        (raw.authorization_subject_sha256 as SQLiteBlob | null) ??
          new Uint8Array(),
        (raw.authorization_security_revision_sha256 as
          | SQLiteBlob
          | null) ?? new Uint8Array(),
      ],
    );
    if (
      !isDurableGrantPromptOutcome(outcome) ||
      approval?.context === undefined ||
      ask.state !== expectedState ||
      ask.resolution === undefined ||
      !equals(TimestampSchema, ask.resolution.resolvedAt!, resolvedAt) ||
      !bytesEqual(raw.resolved_space_seq as SQLiteBlob, spaceSeq) ||
      !bytesEqual(raw.resolved_grant_audit_seq as SQLiteBlob, auditSeq) ||
      spaceEnvelope === undefined ||
      spaceEnvelope.stream?.kind !== StreamKind.SPACE_LEDGER ||
      spaceEnvelope.stream.scopeUid !== ask.spaceUid ||
      spaceEnvelope.seq !== decodeSequence(spaceSeq) ||
      spaceEnvelope.participantUid !==
        (answered
          ? raw.answering_participant_uid as string
          : undefined) ||
      resolvedEvent?.askUid !== askUid ||
      resolvedEvent.state !== expectedState ||
      resolvedEvent.resolution === undefined ||
      !equals(AskResolutionSchema, resolvedEvent.resolution, ask.resolution) ||
      auditEnvelope === undefined ||
      auditEnvelope.seq !== decodeSequence(auditSeq) ||
      auditEnvelope.participantUid !==
        (answered
          ? raw.answering_participant_uid as string
          : undefined) ||
      auditRow?.actor_principal_uid !==
        (answered ? raw.answering_principal_uid as string : null) ||
      promptEvent?.askUid !== askUid ||
      promptEvent.outcomeRef !== outcome ||
      promptEvent.grantUid !== (grantUid ?? undefined) ||
      promptEvent.authorizationMethodRef !==
        ((raw.authorization_method_ref as string | null) ?? undefined) ||
      (
        promptEvent.authorizationAssertionSha256 === undefined
          ? raw.authorization_assertion_sha256 !== null
          : !bytesEqual(
            promptEvent.authorizationAssertionSha256,
            raw.authorization_assertion_sha256 as SQLiteBlob,
          )
      ) ||
      (persistent
        ? grantUid === null ||
          grantAuditSeq === null ||
          auditedGrant === undefined ||
          auditedGrant.grantUid !== grantUid ||
          decodeSequence(grantAuditSeq) >= decodeSequence(auditSeq) ||
          auditedGrant.principalUid !== approval.context.principalUid ||
          auditedGrant.participantUid !== approval.context.participantUid ||
          auditedGrant.capability !== approval.context.capability ||
          auditedGrant.level !== approval.context.level ||
          auditedGrant.decision !==
            (outcome === "deny_always"
              ? GrantDecision.DENY
              : GrantDecision.ALLOW) ||
          auditedGrant.scope === undefined ||
          !equals(
            GrantScopeSchema,
            auditedGrant.scope,
            grantScopeForEvaluationContext(approval.context),
          )
        : grantUid !== null || grantAuditSeq !== null) ||
      (answered
        ? answer === undefined ||
          expiry !== undefined ||
          answer.selectedOptionKey !== outcome ||
          answer.answeringParticipantUid !== raw.answering_participant_uid ||
          answer.answeringClientUid !==
            ((raw.answering_client_uid as string | null) ?? undefined) ||
          answer.committedMode !== AnswerCommitMode.FORK_RESUME ||
          response === undefined ||
          response.ask === undefined ||
          !equals(AskSchema, response.ask, ask) ||
          raw.answer_request_sha256 === null ||
          raw.answer_response_sha256 === null ||
          !bytesEqual(
            raw.answer_response_sha256 as SQLiteBlob,
            sha256(responseBytes!),
          )
        : answer !== undefined ||
          expiry?.reason !== "timeout" ||
          response !== undefined ||
          raw.answering_principal_uid !== null ||
          raw.answering_participant_uid !== null ||
          raw.answering_client_uid !== null ||
          raw.answer_idempotency_key !== null ||
          raw.answer_request_sha256 !== null ||
          raw.answer_response_sha256 !== null) ||
      (proofPresent
        ? subjectSha256 === undefined ||
          !bytesEqual(
            raw.authorization_subject_sha256 as SQLiteBlob,
            subjectSha256,
          ) ||
          (raw.authorization_assertion_sha256 as SQLiteBlob).byteLength !==
            32 ||
          (raw.authorization_security_revision_sha256 as SQLiteBlob)
              .byteLength !== 32
        : raw.authorization_assertion_sha256 !== null ||
          raw.authorization_subject_sha256 !== null ||
          raw.authorization_security_revision_sha256 !== null) ||
      !bytesEqual(raw.resolution_sha256 as SQLiteBlob, resolutionSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Grant prompt resolution is invalid",
      );
    }
    const creator = database.query(
      `SELECT action.owner_principal_uid, action.method,
              action.idempotency_key, action.action_sha256,
              evaluation.evaluation_index, evaluation.subject_kind,
              evaluation.context_sha256, evaluation.evaluation_sha256
       FROM work_start_prompt_evaluations AS evaluation
       JOIN work_start_prompt_actions AS action
         ON action.owner_principal_uid = evaluation.owner_principal_uid
        AND action.method = evaluation.method
        AND action.idempotency_key = evaluation.idempotency_key
       WHERE evaluation.evaluation_audit_seq = ?`,
    ).get(raw.initial_evaluation_audit_seq as SQLiteBlob) as
      Record<string, SQLiteBlob | string | number> | null;
    if (creator === null) {
      throw new DurableLedgerInvariantError(
        "stored Grant prompt creator is missing",
      );
    }
    if (outcome === "allow_once") {
      expectedOnceCount += 1;
      const once = database.query(
        `SELECT * FROM grant_once_authorizations WHERE ask_uid = ?`,
      ).get(askUid) as
        Record<string, SQLiteBlob | string | number | null> | null;
      const authorizationSha256 = once === null
        ? undefined
        : framedSha256(
          "spaces.v1/grant-once-authorization/1",
          [
            UTF8_ENCODER.encode(askUid),
            resolutionSha256,
            auditSeq,
            creator.action_sha256 as SQLiteBlob,
            UTF8_ENCODER.encode(
              creator.owner_principal_uid as string,
            ),
            UTF8_ENCODER.encode(creator.method as string),
            UTF8_ENCODER.encode(creator.idempotency_key as string),
            encodeSequence(BigInt(creator.evaluation_index as number)),
            Uint8Array.of(creator.subject_kind as number),
            creator.context_sha256 as SQLiteBlob,
            creator.evaluation_sha256 as SQLiteBlob,
          ],
        );
      if (
        once === null ||
        once.owner_principal_uid !== creator.owner_principal_uid ||
        once.owner_method !== creator.method ||
        once.owner_idempotency_key !== creator.idempotency_key ||
        !bytesEqual(
          once.context_sha256 as SQLiteBlob,
          creator.context_sha256 as SQLiteBlob,
        ) ||
        !bytesEqual(once.resolution_audit_seq as SQLiteBlob, auditSeq) ||
        authorizationSha256 === undefined ||
        !bytesEqual(
          once.authorization_sha256 as SQLiteBlob,
          authorizationSha256,
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored Grant once authorization is invalid",
        );
      }
    } else if (
      outcome === "deny_once" ||
      outcome === "deny_always" ||
      outcome === "expired"
    ) {
      expectedRefusalCount += 1;
      const refusal = database.query(
        `SELECT * FROM work_start_prompt_refusals
         WHERE owner_principal_uid = ? AND method = ?
           AND idempotency_key = ?`,
      ).get(
        creator.owner_principal_uid as string,
        creator.method as string,
        creator.idempotency_key as string,
      ) as Record<string, SQLiteBlob | string | number> | null;
      if (refusal === null) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt refusal is missing",
        );
      }
      const denialBytes = refusal.denial as SQLiteBlob;
      const errorBytes = refusal.error as SQLiteBlob;
      const refusalSha256 = framedSha256(
        "spaces.v1/work-start-prompt-refusal/1",
        [
          creator.action_sha256 as SQLiteBlob,
          UTF8_ENCODER.encode(askUid),
          resolutionSha256,
          auditSeq,
          resolvedAtBytes,
          UTF8_ENCODER.encode(outcome),
          sha256(denialBytes),
          sha256(errorBytes),
        ],
      );
      const expectedCause = outcome === "deny_always"
        ? EvaluateGrantResponse_DenyCause.EXPLICIT
        : EvaluateGrantResponse_DenyCause.DEFAULT;
      const denial = decodeStoredCanonical(
        GrantDenialSchema,
        denialBytes,
        "stored Work prompt refusal denial is invalid",
      );
      const error = decodeStoredCanonical(
        ErrorSchema,
        errorBytes,
        "stored Work prompt refusal Error is invalid",
      );
      const actionAuthorizations = database.query(
        `SELECT state, retired_terminal_kind, retired_terminal_sha256
         FROM grant_once_authorizations
         WHERE owner_principal_uid = ? AND owner_method = ?
           AND owner_idempotency_key = ?`,
      ).all(
        creator.owner_principal_uid as string,
        creator.method as string,
        creator.idempotency_key as string,
      ) as Array<{
        state: number;
        retired_terminal_kind: number | null;
        retired_terminal_sha256: SQLiteBlob | null;
      }>;
      if (
        refusal.ask_uid !== askUid ||
        refusal.outcome_ref !== outcome ||
        !bytesEqual(refusal.resolution_audit_seq as SQLiteBlob, auditSeq) ||
        !bytesEqual(refusal.resolved_at as SQLiteBlob, resolvedAtBytes) ||
        denial.capability !== approval.context.capability ||
        denial.requestedLevel !== approval.context.level ||
        denial.decision !== GrantDecision.DENY ||
        denial.denyCause !== expectedCause ||
        denial.askUid !== undefined ||
        error.code !== ErrorCode.PERMISSION_DENIED ||
        error.message !== "grant denied" ||
        error.retryable ||
        !bytesEqual(
          refusal.denial_sha256 as SQLiteBlob,
          sha256(denialBytes),
        ) ||
        !bytesEqual(
          refusal.error_sha256 as SQLiteBlob,
          sha256(errorBytes),
        ) ||
        !bytesEqual(
          refusal.refusal_sha256 as SQLiteBlob,
          refusalSha256,
        ) ||
        actionAuthorizations.some((authorization) =>
          authorization.state !== 3 ||
          authorization.retired_terminal_kind !== 2 ||
          authorization.retired_terminal_sha256 === null ||
          !bytesEqual(
            authorization.retired_terminal_sha256,
            refusalSha256,
          )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work prompt refusal is invalid",
        );
      }
    }
  }
  const onceCount = (
    database.query(
      "SELECT COUNT(*) AS count FROM grant_once_authorizations",
    ).get() as { count: number }
  ).count;
  const refusalCount = (
    database.query(
      "SELECT COUNT(*) AS count FROM work_start_prompt_refusals",
    ).get() as { count: number }
  ).count;
  if (
    onceCount !== expectedOnceCount ||
    refusalCount !== expectedRefusalCount
  ) {
    throw new DurableLedgerInvariantError(
      "Grant prompt terminal reverse coverage is invalid",
    );
  }
}
