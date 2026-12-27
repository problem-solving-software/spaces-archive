import { requireHarnessPermissionOwnerInsideTransaction } from "./harness-permission-guards.ts";
import { harnessPermissionPage } from "./harness-permission-page.ts";
import { create } from "@bufbuild/protobuf";
import {
  EvaluateGrantRequestSchema, EvaluationDeniedSchema, GrantAuditEventSchema,
  GrantDecision, GrantDenialSchema, GrantLevel,
  type GrantDenial,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { DeferredGrantExpiryCommit } from "./durable-grant-expiry-materialization.ts";
import { ParticipantSchema, SpaceSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { DurableGrantExpiryResult, DurableWorkActor, GrantPage, GrantPageQuery } from "./durable-space-ledger.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readOptional, readRequired } from "./durable-space-ledger-kernel.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { ledgerListGrantPage } from "./dla-grant.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import { normalizeSQLiteError, requireTypedUID, timestamp } from "./durable-space-ledger-support.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction, lg3TrustedNow, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";

export type DurableGrantListOutcome = (
  | { readonly case: "page"; readonly page: GrantPage }
  | { readonly case: "denied"; readonly denial: GrantDenial }
  | { readonly case: "missingSpace" }
) & { readonly grantExpiry: DurableGrantExpiryResult; readonly grantAuditEnvelopes: readonly EventEnvelope[] };

export function listGrantsEnforced(
  ctx: lg3Ctx, query: GrantPageQuery, actor: DurableWorkActor, effects: GrantManagementReadEffects, profile?: "harness",
): DurableGrantListOutcome {
  requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Grant actor participant_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  const transaction = ctx.database.transaction((): DurableGrantListOutcome => {
    if (profile === "harness") requireHarnessPermissionOwnerInsideTransaction(ctx, actor);
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(ctx.database, actor.principalUid, head).principal;
    const participant = readRequired(ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema);
    if (participant.deactivatedAt !== undefined || participant.principalUid !== actor.principalUid) {
      throw new DurableLedgerInvariantError("Grant list actor participant is inactive or ownership is invalid");
    }
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) throw new DurableLedgerInvariantError("Grant list requires durable evaluator authority");
    const at = lg3TrustedNow(ctx);
    const expiry = effects.materializeExpiry(head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, commits);
    const context = create(EvaluateGrantRequestSchema, {
      principalUid: actor.principalUid, participantUid: actor.participantUid,
      capability: "core.grants/1", level: GrantLevel.READ,
      ...(query.spaceUid === undefined ? {} : { spaceUid: query.spaceUid }),
    });
    const evaluation = evaluateCurrentGrantSnapshot(ctx.database, authority, context,
      principal.disabledAt === undefined, BigInt(at.getTime()) * 1_000_000n);
    if (evaluation.response.decision !== GrantDecision.ALLOW) {
      const audit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes,
        head.hostUid, create(GrantAuditEventSchema, { kind: { case: "evaluationDenied", value: create(EvaluationDeniedSchema, {
          context, denyCause: evaluation.response.denyCause,
        }) } }), actor.principalUid, actor.participantUid, at);
      return { case: "denied", grantExpiry: expiry,
        denial: create(GrantDenialSchema, { capability: context.capability, requestedLevel: context.level,
          decision: evaluation.response.decision, denyCause: evaluation.response.denyCause }),
        grantAuditEnvelopes: [...expiry.grantAuditEnvelopes, audit] };
    }
    if (query.spaceUid !== undefined && readOptional(ctx.database, "spaces", "space_uid", query.spaceUid, SpaceSchema) === undefined) {
      return { case: "missingSpace", grantExpiry: expiry, grantAuditEnvelopes: expiry.grantAuditEnvelopes };
    }
    const page = profile === "harness" ? harnessPermissionPage(ctx.database, query, actor.principalUid) : ledgerListGrantPage(ctx.database, query);
    return { case: "page", page, grantExpiry: expiry, grantAuditEnvelopes: expiry.grantAuditEnvelopes };
  });
  try {
    const result = transaction.immediate();
    effects.publishGrantAudit(result.grantAuditEnvelopes);
    for (const commit of commits) effects.publishSpace(commit);
    for (const commit of commits) if (commit.attentionSequence !== undefined) effects.publishAttention(commit.attentionSequence);
    return result;
  } catch (error) {
    commits.length = 0;
    throw normalizeSQLiteError(error);
  }
}
