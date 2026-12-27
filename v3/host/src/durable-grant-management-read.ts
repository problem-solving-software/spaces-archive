import { isHarnessExecutionGrant, requireHarnessPermissionOwnerInsideTransaction } from "./harness-permission-guards.ts";
import { create } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema, EvaluationDeniedSchema, GrantAuditEventSchema,
  GrantDecision, GrantDenialSchema, GrantLevel, type GrantDenial,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { GetGrantResponseSchema, type GetGrantResponse } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { DurableGrantExpiryResult, DurableWorkActor } from "./durable-space-ledger.ts";
import type { DeferredGrantExpiryCommit } from "./durable-grant-expiry-materialization.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { normalizeSQLiteError, requireTypedUID, timestamp } from "./durable-space-ledger-support.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { ledgerFindGrant, ledgerFindGrantAuthorizationScope } from "./dla-grant.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import { lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction, lg3TrustedNow, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";

export type DurableGrantReadOutcome = (
  | { readonly case: "found"; readonly response: GetGrantResponse; readonly grantExpiry: DurableGrantExpiryResult }
  | { readonly case: "denied"; readonly denial: GrantDenial; readonly grantExpiry: DurableGrantExpiryResult }
  | { readonly case: "missing"; readonly grantExpiry?: DurableGrantExpiryResult }
) & { readonly grantAuditEnvelopes: readonly EventEnvelope[] };

export interface GrantManagementReadEffects {
  materializeExpiry(hostUid: string, forceAt: Timestamp, at: Date, commits: DeferredGrantExpiryCommit[]): DurableGrantExpiryResult;
  publishGrantAudit(envelopes: readonly EventEnvelope[]): void;
  publishSpace(commit: DeferredGrantExpiryCommit): void;
  publishAttention(sequence: bigint): void;
}

/** Transactional failure whose details would disclose an unauthorized target's existence. */
export class ConcealedGrantReadError extends Error {
  constructor(cause: unknown) {
    super("Grant read failure is concealed", { cause });
    this.name = "ConcealedGrantReadError";
  }
}

/** Scope metadata, caller enforcement and retained target read share one write snapshot. */
export function getGrantEnforced(
  ctx: lg3Ctx, grantUid: string, actor: DurableWorkActor, effects: GrantManagementReadEffects, profile?: "harness",
): DurableGrantReadOutcome {
  requireTypedUID(grantUid, "grt", "grant_uid");
  requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Grant actor participant_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  let targetScopeKnown = false;
  let callerMaySeeFailure = false;
  const transaction = ctx.database.transaction((): DurableGrantReadOutcome => {
    if (profile === "harness") requireHarnessPermissionOwnerInsideTransaction(ctx, actor);
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(ctx.database, actor.principalUid, head).principal;
    const participant = readRequired(ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema);
    if (participant.deactivatedAt !== undefined || participant.principalUid !== actor.principalUid) {
      throw new DurableLedgerInvariantError("Grant read actor participant is inactive or ownership is invalid");
    }
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) throw new DurableLedgerInvariantError("Grant read requires durable evaluator authority");
    const scope = ledgerFindGrantAuthorizationScope(ctx.database, grantUid);
    if (scope === undefined) return { case: "missing", grantAuditEnvelopes: [] };
    targetScopeKnown = true;
    const at = lg3TrustedNow(ctx);
    const context = create(EvaluateGrantRequestSchema, {
      principalUid: actor.principalUid, participantUid: actor.participantUid,
      capability: "core.grants/1", level: GrantLevel.READ,
      ...(profile !== "harness" && "spaceUid" in scope ? { spaceUid: scope.spaceUid } : {}),
    });
    // This pure preflight controls error visibility only. It never admits the target read.
    callerMaySeeFailure = evaluateCurrentGrantSnapshot(ctx.database, authority, context,
      principal.disabledAt === undefined, BigInt(at.getTime()) * 1_000_000n).response.decision === GrantDecision.ALLOW;
    const grantExpiry = effects.materializeExpiry(head.hostUid, timestamp(new Date(at.getTime() + 1_000)), at, commits);
    const { response } = evaluateCurrentGrantSnapshot(ctx.database, authority, context,
      principal.disabledAt === undefined, BigInt(at.getTime()) * 1_000_000n);
    callerMaySeeFailure = response.decision === GrantDecision.ALLOW;
    if (response.decision !== GrantDecision.ALLOW) {
      const audit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes,
        head.hostUid, create(GrantAuditEventSchema, { kind: { case: "evaluationDenied",
          value: create(EvaluationDeniedSchema, { context, denyCause: response.denyCause }),
        } }), actor.principalUid, actor.participantUid, at);
      return { case: "denied", grantExpiry,
        denial: create(GrantDenialSchema, { capability: context.capability, requestedLevel: context.level,
          decision: response.decision, denyCause: response.denyCause }),
        grantAuditEnvelopes: [...grantExpiry.grantAuditEnvelopes, audit],
      };
    }
    const grant = ledgerFindGrant(ctx.database, grantUid);
    if (grant === undefined) throw new DurableLedgerInvariantError("Grant disappeared inside its read snapshot");
    if (profile === "harness" && !isHarnessExecutionGrant(grant, actor.principalUid)) return { case: "missing", grantExpiry, grantAuditEnvelopes: grantExpiry.grantAuditEnvelopes };
    return { case: "found", response: create(GetGrantResponseSchema, { grant }), grantExpiry,
      grantAuditEnvelopes: grantExpiry.grantAuditEnvelopes };
  });
  let result: DurableGrantReadOutcome;
  try {
    result = transaction.immediate();
  } catch (error) {
    commits.length = 0;
    if (targetScopeKnown && !callerMaySeeFailure) throw new ConcealedGrantReadError(error);
    throw normalizeSQLiteError(error);
  }
  // Never conceal failures after commit: durable authority loss must reach its recovery owner.
  effects.publishGrantAudit(result.grantAuditEnvelopes);
  for (const commit of commits) effects.publishSpace(commit);
  for (const commit of commits) if (commit.attentionSequence !== undefined) effects.publishAttention(commit.attentionSequence);
  return result;
}
