import { create } from "@bufbuild/protobuf";
import {
  EvaluateGrantRequestSchema, EvaluationDeniedSchema, GrantAuditEventSchema,
  GrantDecision, GrantDenialSchema, GrantLevel, type AutonomySession,
  type GrantDenial,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { DeferredGrantExpiryCommit } from "./durable-grant-expiry-materialization.ts";
import type {
  AutonomySessionPage, AutonomySessionPageQuery,
  AutonomySessionSnapshot, DurableGrantExpiryResult, DurableWorkActor,
} from "./durable-space-ledger.ts";
import { ParticipantSchema, SpaceSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readOptional, readRequired } from "./durable-space-ledger-kernel.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import { lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction, lg3TrustedNow, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";
import { lg3AutonomySessionAt, lg3FindAutonomySession, lg3FindAutonomySessionAuthorizationScope, lg3ListAutonomySessionPage } from "./z-durable-ledger-ops2-group2.ts";
import { normalizeSQLiteError, requireTypedUID, timestamp } from "./durable-space-ledger-support.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { ConcealedGrantReadError } from "./durable-grant-management-read.ts";

export type DurableAutonomyReadBase = {
  readonly grantExpiry: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
};
export type DurableAutonomyPointRead = DurableAutonomyReadBase &
  ({ readonly case: "found"; readonly session: AutonomySession } |
   { readonly case: "missingUnauthorized" } |
   { readonly case: "missing" } |
   { readonly case: "denied"; readonly denial: GrantDenial }) |
  { readonly case: "missingUnauthorized" };
export type DurableAutonomyListRead = DurableAutonomyReadBase &
  ({ readonly case: "page"; readonly page: AutonomySessionPage } |
   { readonly case: "denied"; readonly denial: GrantDenial } |
   { readonly case: "missingSpace" });

function actorContext(actor: DurableWorkActor, scope?: { readonly hostWide: true } | { readonly spaceUid: string }) {
  return create(EvaluateGrantRequestSchema, {
    principalUid: actor.principalUid, participantUid: actor.participantUid,
    capability: "core.grants/1", level: GrantLevel.READ,
    ...(scope !== undefined && "spaceUid" in scope ? { spaceUid: scope.spaceUid } : {}),
  });
}

function authorize(
  ctx: lg3Ctx, actor: DurableWorkActor,
  scope: { readonly hostWide: true } | { readonly spaceUid: string },
  effects: GrantManagementReadEffects, commits: DeferredGrantExpiryCommit[],
  onVisibility: (maySeeFailure: boolean) => void = () => {},
): { readonly headHostUid: string; readonly at: Date; readonly expiry: DurableGrantExpiryResult; readonly denial?: GrantDenial } {
  const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
  const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(ctx.database, actor.principalUid, head).principal;
  const participant = readRequired(ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema);
  if (participant.deactivatedAt !== undefined || participant.principalUid !== actor.principalUid) throw new DurableLedgerInvariantError("Autonomy actor participant is inactive or ownership is invalid");
  if (ctx.grantEvaluatorAuthority === undefined) throw new DurableLedgerInvariantError("Autonomy read requires durable evaluator authority");
  const at = lg3TrustedNow(ctx);
  const context = actorContext(actor, scope);
  const evaluation = evaluateCurrentGrantSnapshot(ctx.database, ctx.grantEvaluatorAuthority, context, principal.disabledAt === undefined, BigInt(at.getTime()) * 1_000_000n);
  onVisibility(evaluation.response.decision === GrantDecision.ALLOW);
  const expiry = effects.materializeExpiry(head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, commits);
  if (evaluation.response.decision === GrantDecision.ALLOW) return { headHostUid: head.hostUid, at, expiry };
  const denial = create(GrantDenialSchema, { capability: context.capability, requestedLevel: context.level, decision: evaluation.response.decision, denyCause: evaluation.response.denyCause });
  const audit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes, head.hostUid, create(GrantAuditEventSchema, { kind: { case: "evaluationDenied", value: create(EvaluationDeniedSchema, { context, denyCause: evaluation.response.denyCause }) } }), actor.principalUid, actor.participantUid, at);
  return { headHostUid: head.hostUid, at, expiry: { ...expiry, grantAuditEnvelopes: [...expiry.grantAuditEnvelopes, audit] }, denial };
}

function publish(effects: GrantManagementReadEffects, result: DurableAutonomyReadBase, commits: readonly DeferredGrantExpiryCommit[]): void {
  effects.publishGrantAudit(result.grantAuditEnvelopes);
  for (const commit of commits) effects.publishSpace(commit);
  for (const commit of commits) if (commit.attentionSequence !== undefined) effects.publishAttention(commit.attentionSequence);
}

export function getAutonomySessionEnforced(ctx: lg3Ctx, uid: string, actor: DurableWorkActor, effects: GrantManagementReadEffects): DurableAutonomyPointRead {
  requireTypedUID(uid, "aut", "autonomy_session_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  let targetScopeKnown = false;
  let callerMaySeeFailure = false;
  const transaction = ctx.database.transaction((): DurableAutonomyPointRead => {
    const scope = lg3FindAutonomySessionAuthorizationScope(ctx, uid);
    if (scope === undefined) return { case: "missingUnauthorized" };
    targetScopeKnown = true;
    const authorization = authorize(ctx, actor, scope, effects, commits, (maySeeFailure) => {
      callerMaySeeFailure = maySeeFailure;
    });
    if (authorization.denial !== undefined) return { case: "denied", denial: authorization.denial, grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
    const session = lg3FindAutonomySession(ctx, uid);
    if (session === undefined) return { case: "missing", grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
    return { case: "found", session, grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
  });
  try {
    const result = transaction.immediate();
    if (result.case !== "missingUnauthorized") publish(effects, result, commits);
    return result;
  } catch (error) {
    commits.length = 0;
    if (targetScopeKnown && !callerMaySeeFailure) throw new ConcealedGrantReadError(error);
    throw normalizeSQLiteError(error);
  }
}

export function listAutonomySessionsEnforced(ctx: lg3Ctx, query: AutonomySessionPageQuery, actor: DurableWorkActor, effects: GrantManagementReadEffects): DurableAutonomyListRead {
  requireTypedUID(actor.principalUid, "pri", "Autonomy actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Autonomy actor participant_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  const transaction = ctx.database.transaction((): DurableAutonomyListRead => {
    const authorization = authorize(ctx, actor, query.spaceUid === undefined ? { hostWide: true } : { spaceUid: query.spaceUid }, effects, commits);
    if (authorization.denial !== undefined) return { case: "denied", denial: authorization.denial, grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
    if (query.spaceUid !== undefined && readOptional(ctx.database, "spaces", "space_uid", query.spaceUid, SpaceSchema) === undefined) return { case: "missingSpace", grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
    const page = lg3ListAutonomySessionPage(ctx, query);
    return { case: "page", page, grantExpiry: authorization.expiry, grantAuditEnvelopes: authorization.expiry.grantAuditEnvelopes };
  });
  try { const result = transaction.immediate(); publish(effects, result, commits); return result; }
  catch (error) { commits.length = 0; throw normalizeSQLiteError(error); }
}

export function autonomySessionAt(ctx: lg3Ctx, uid: string, sequence?: bigint): AutonomySessionSnapshot { return lg3AutonomySessionAt(ctx, uid, sequence); }
export function findAutonomySession(ctx: lg3Ctx, uid: string): AutonomySession | undefined { return lg3FindAutonomySession(ctx, uid); }
export function findAutonomySessionAuthorizationScope(ctx: lg3Ctx, uid: string): { readonly hostWide: true } | { readonly spaceUid: string } | undefined { return lg3FindAutonomySessionAuthorizationScope(ctx, uid); }
export function listAutonomySessionPage(ctx: lg3Ctx, query: AutonomySessionPageQuery): AutonomySessionPage { return lg3ListAutonomySessionPage(ctx, query); }
