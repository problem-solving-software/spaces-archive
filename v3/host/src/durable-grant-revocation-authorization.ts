import { create } from "@bufbuild/protobuf";
import { EvaluateGrantRequestSchema, EvaluationDeniedSchema, GrantAuditEventSchema, GrantDecision, GrantDenialSchema, GrantLevel, type GrantDenial } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { DurableWorkActor, DurableGrantExpiryResult } from "./durable-space-ledger.ts";
import type { lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";
import { lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction } from "./z-durable-ledger-ops2-group0.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

/** Raised only after the enclosing transaction has committed its non-prompting refusal audit. */
export class HarnessPermissionManagementDenied extends DurableLedgerInvariantError {
  constructor(readonly denial: GrantDenial, readonly grantAuditEnvelopes: readonly EventEnvelope[], readonly precedingExpiry?: DurableGrantExpiryResult) {
    super("Harness permission management was denied");
  }
}

/** Extracted ordinary revocation gate; the narrow profile adds committed denial audit. */
export function authorizeGrantRevocationInsideTransaction(ctx: lg3Ctx, actor: DurableWorkActor, at: Date, profile?: "harness", precedingExpiry?: DurableGrantExpiryResult): HarnessPermissionManagementDenied | undefined {
  if (!ctx.database.inTransaction) throw new DurableLedgerInvariantError("Grant revocation requires a transaction");
  const authority = ctx.grantEvaluatorAuthority;
  if (!authority) throw new DurableLedgerInvariantError("RevokeGrant requires durable Grant evaluator authority");
  const context = create(EvaluateGrantRequestSchema, {
    principalUid: actor.principalUid, participantUid: actor.participantUid, capability: "core.grants/1", level: GrantLevel.WRITE,
  });
  const evaluation = evaluateCurrentGrantSnapshot(ctx.database, authority, context, true, BigInt(at.getTime()) * 1_000_000n);
  if (evaluation.response.decision === GrantDecision.ALLOW) return undefined;
  if (profile !== "harness") throw new DurableLedgerInvariantError(evaluation.response.decision === GrantDecision.PROMPT
    ? "RevokeGrant authorization requires unavailable PROMPT handling" : "RevokeGrant actor lacks core.grants/1 WRITE authority");
  const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
  const audit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes, head.hostUid,
    create(GrantAuditEventSchema, { kind: { case: "evaluationDenied", value: create(EvaluationDeniedSchema, { context, denyCause: evaluation.response.denyCause }) } }), actor.principalUid, actor.participantUid, at);
  return new HarnessPermissionManagementDenied(create(GrantDenialSchema, {
    capability: context.capability, requestedLevel: context.level, decision: evaluation.response.decision, denyCause: evaluation.response.denyCause,
  }), [...(precedingExpiry?.grantAuditEnvelopes ?? []), audit], precedingExpiry);
}
