import { HARNESS_PERMISSION_CREATE_METHOD, isHarnessExecutionGrant, HarnessPermissionScopeConflict, requireHarnessPermissionOwnerInsideTransaction, requireHarnessCreateNaturalKeyInsideTransaction } from "./harness-permission-guards.ts";
import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema,
  EvaluationDeniedSchema,
  GrantAuditEventSchema,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { evaluateGrant } from "./grant-evaluator.ts";
import { ledgerReplayCreateGrantEnforcement } from "./durable-grant-creation-replay.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { readRequired, insertIdempotencyResult } from "./durable-space-ledger-kernel.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import {
  lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";
import { upsertGrantInsideTransaction } from "./durable-ledger-ops.ts";
import {
  normalizeCreateGrantRequest,
  normalizeSQLiteError,
  requireTypedUID,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  grantAuditSequenceInsideTransaction,
  grantSetAtAuditSequenceInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import type {
  DurableGrantCreationOutcome,
  DurableGrantExpiryResult,
  DurableIdempotencyKey,
  DurableWorkActor,
} from "./durable-space-ledger.ts";
import { CREATE_GRANT_METHOD } from "./durable-space-ledger.ts";

function mergeExpiry(...results: readonly DurableGrantExpiryResult[]): DurableGrantExpiryResult {
  return {
    grantAuditEnvelopes: results.flatMap((result) => result.grantAuditEnvelopes),
    expiredGrantUids: results.flatMap((result) => result.expiredGrantUids),
    leaseCutoffs: results.flatMap((result) => result.leaseCutoffs),
    recoverySuccessorCutoffs: results.flatMap((result) => result.recoverySuccessorCutoffs),
    pendingGenerationTeardowns: results.flatMap((result) => result.pendingGenerationTeardowns),
  };
}

export function createGrantEnforced(
  ctx: lg3Ctx,
  request: Parameters<typeof normalizeCreateGrantRequest>[0],
  allocateGrantUid: () => string,
  actor: DurableWorkActor,
  at: Date,
  effects: GrantManagementReadEffects,
  profile?: "harness",
): DurableGrantCreationOutcome {
  const method = profile === "harness" ? HARNESS_PERMISSION_CREATE_METHOD : CREATE_GRANT_METHOD;
  const replay = profile === "harness" ? undefined : ledgerReplayCreateGrantEnforcement(ctx.database, request, actor, method);
  if (replay !== undefined) return replay;
  const normalized = normalizeCreateGrantRequest(request);
  if (profile === "harness" && !isHarnessExecutionGrant(normalized, actor.principalUid)) throw new HarnessPermissionScopeConflict("Grant is outside the harness permission profile");
  const requestBytes = canonicalProtoBytes(CreateGrantRequestSchema, normalized);
  const idempotency: DurableIdempotencyKey = {
    principalUid: actor.principalUid,
    method,
    key: request.idempotencyKey,
    requestBytes,
  };
  const expiryDeferredCommits: Array<{
    readonly spaceUid: string;
    readonly envelope: EventEnvelope;
    readonly attentionSequence?: bigint;
  }> = [];
  const transaction = ctx.database.transaction(() => {
    if (profile === "harness") requireHarnessPermissionOwnerInsideTransaction(ctx, actor);
    const racedReplay = ledgerReplayCreateGrantEnforcement(ctx.database, request, actor, method);
    if (racedReplay !== undefined) return racedReplay;
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const actorPrincipal = requirePrincipalAuthorizationAtHeadInsideTransaction(
      ctx.database, actor.principalUid, head).principal;
    const actorParticipant = readRequired(
      ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema);
    const principalActive = actorPrincipal.disabledAt === undefined &&
      actorParticipant.deactivatedAt === undefined && actorParticipant.principalUid === actor.principalUid;
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) {
      throw new DurableLedgerInvariantError(
        "CreateGrant requires durable Grant evaluator authority");
    }
    const precedingExpiry = effects.materializeExpiry(
      head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, expiryDeferredCommits);
    const grantAuditAsOf = grantAuditSequenceInsideTransaction(ctx.database);
    const grants = grantSetAtAuditSequenceInsideTransaction(ctx.database, grantAuditAsOf).grants;
    const context = create(EvaluateGrantRequestSchema, {
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      capability: "core.grants/1",
      level: GrantLevel.WRITE,
    });
    const evaluation = evaluateGrant({
      securityProfile: authority.securityProfile,
      capabilityRegistry: authority.capabilityRegistry,
      localOwnerPrincipalUid: authority.localOwnerPrincipalUid,
      principalActive,
      grants,
      context,
      evaluatedAtUnixNanos: BigInt(at.getTime()) * 1_000_000n,
    });
    if (evaluation.response.decision !== GrantDecision.ALLOW) {
      const audit = appendGrantAuditInsideTransaction(
        ctx.database,
        ctx.grantAuditEventMaxFrameBytes,
        head.hostUid,
        create(GrantAuditEventSchema, {
          kind: {
            case: "evaluationDenied",
            value: create(EvaluationDeniedSchema, {
              context,
              denyCause: evaluation.response.denyCause,
            }),
          },
        }),
        actor.principalUid,
        actor.participantUid,
        at);
      const denial = create(GrantDenialSchema, {
        capability: context.capability,
        requestedLevel: context.level,
        decision: evaluation.response.decision,
        denyCause: evaluation.response.denyCause,
      });
      const error = create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED,
        message: "grant denied",
        retryable: false,
        details: [anyPack(GrantDenialSchema, denial)],
      });
      insertIdempotencyResult(
        ctx.database, idempotency, ErrorSchema.typeName,
        canonicalProtoBytes(ErrorSchema, error));
      return {
        case: "denied",
        error,
        denial,
        replayed: false,
        grantAuditEnvelopes: [...precedingExpiry.grantAuditEnvelopes, audit],
        grantExpiry: precedingExpiry,
      } satisfies DurableGrantCreationOutcome;
    }
    if (profile === "harness") requireHarnessCreateNaturalKeyInsideTransaction(ctx.database, actor.principalUid);
    const candidateGrantUid = allocateGrantUid();
    requireTypedUID(candidateGrantUid, "grt", "candidate grant_uid");
    const mutation = upsertGrantInsideTransaction(
      ctx.database,
      ctx.grantAuditEventMaxFrameBytes,
      { normalized, candidateGrantUid, actor, at, head, authority });
    const response = create(CreateGrantResponseSchema, { grant: mutation.grant });
    insertIdempotencyResult(
      ctx.database,
      idempotency,
      CreateGrantResponseSchema.typeName,
      canonicalProtoBytes(CreateGrantResponseSchema, response));
    const terminalExpiry = effects.materializeExpiry(
      head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, expiryDeferredCommits);
    return {
      case: "created",
      result: {
        response,
        replayed: false,
        created: mutation.created,
        grantAuditEnvelopes: [
          ...precedingExpiry.grantAuditEnvelopes,
          mutation.auditEnvelope,
          ...terminalExpiry.grantAuditEnvelopes,
        ],
        grantExpiry: mergeExpiry(precedingExpiry, terminalExpiry),
      },
    } satisfies DurableGrantCreationOutcome;
  });
  try {
    const result = transaction.immediate();
    effects.publishGrantAudit(
      result.case === "created" ? result.result.grantAuditEnvelopes : result.grantAuditEnvelopes);
    for (const commit of expiryDeferredCommits) effects.publishSpace(commit);
    for (const commit of expiryDeferredCommits) {
      if (commit.attentionSequence !== undefined) {
        effects.publishAttention(commit.attentionSequence);
      }
    }
    return result;
  } catch (error) {
    expiryDeferredCommits.length = 0;
    throw normalizeSQLiteError(error);
  }
}
