import { create } from "@bufbuild/protobuf";
import {
  EvaluateGrantRequestSchema,
  EvaluationDeniedSchema,
  GrantAuditEventSchema,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel,
  type GrantDenial,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { DurableGrantExpiryResult, DurableWorkActor } from "./durable-space-ledger.ts";
import type { DeferredGrantExpiryCommit } from "./durable-grant-expiry-materialization.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import {
  requirePrincipalAuthorizationAtHeadInsideTransaction,
} from "./z-dlo-misc-group2-group1.ts";
import {
  lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction,
  lg3TrustedNow,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  normalizeSQLiteError,
  requireTypedUID,
  timestamp,
} from "./durable-space-ledger-support.ts";

export type DurablePrincipalManagementAuthorizationBase = {
  readonly grantExpiry: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
};
export type DurablePrincipalManagementAuthorization =
  DurablePrincipalManagementAuthorizationBase &
  ({ readonly case: "allowed" } | { readonly case: "denied"; readonly denial: GrantDenial });

export function authorizeHostwideGrantManagementRead(
  ctx: lg3Ctx,
  actor: DurableWorkActor,
  effects: GrantManagementReadEffects,
): DurablePrincipalManagementAuthorization {
  requireTypedUID(actor.principalUid, "pri", "Principal actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Principal actor participant_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  const transaction = ctx.database.transaction(
    (): DurablePrincipalManagementAuthorization => {
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(
      ctx.database, actor.principalUid, head).principal;
    const participant = readRequired(
      ctx.database, "participants", "participant_uid", actor.participantUid,
      ParticipantSchema);
    if (participant.deactivatedAt !== undefined ||
      participant.principalUid !== actor.principalUid) {
      throw new DurableLedgerInvariantError(
        "Principal actor participant is inactive or ownership is invalid");
    }
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) {
      throw new DurableLedgerInvariantError(
        "Principal management read requires durable evaluator authority");
    }
    const at = lg3TrustedNow(ctx);
    const expiry = effects.materializeExpiry(
      head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, commits);
    const context = create(EvaluateGrantRequestSchema, {
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      capability: "core.grants/1",
      level: GrantLevel.READ,
    });
    const evaluation = evaluateCurrentGrantSnapshot(
      ctx.database, authority, context, principal.disabledAt === undefined,
      BigInt(at.getTime()) * 1_000_000n);
    if (evaluation.response.decision !== GrantDecision.ALLOW) {
      const audit = appendGrantAuditInsideTransaction(
        ctx.database, ctx.grantAuditEventMaxFrameBytes, head.hostUid,
        create(GrantAuditEventSchema, {
          kind: {
            case: "evaluationDenied",
            value: create(EvaluationDeniedSchema, {
              context, denyCause: evaluation.response.denyCause,
            }),
          },
        }), actor.principalUid, actor.participantUid, at);
      return {
        case: "denied",
        denial: create(GrantDenialSchema, {
          capability: context.capability,
          requestedLevel: context.level,
          decision: evaluation.response.decision,
          denyCause: evaluation.response.denyCause,
        }),
        grantExpiry: expiry,
        grantAuditEnvelopes: [...expiry.grantAuditEnvelopes, audit],
      };
    }
    return {
      case: "allowed",
      grantExpiry: expiry,
      grantAuditEnvelopes: expiry.grantAuditEnvelopes,
    };
  });
  let result: DurablePrincipalManagementAuthorization;
  try {
    result = transaction.immediate();
  } catch (error) {
    commits.length = 0;
    throw normalizeSQLiteError(error);
  }
  effects.publishGrantAudit(result.grantAuditEnvelopes);
  for (const commit of commits) effects.publishSpace(commit);
  for (const commit of commits) {
    if (commit.attentionSequence !== undefined) {
      effects.publishAttention(commit.attentionSequence);
    }
  }
  return result;
}

/** Compatibility name for existing Principal management read callers. */
export const authorizePrincipalManagementRead = authorizeHostwideGrantManagementRead;
