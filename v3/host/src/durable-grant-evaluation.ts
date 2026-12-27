import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import {
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  evaluateGrant,
  type GrantEvaluationResult,
} from "./grant-evaluator.ts";
import {
  grantAuditSequenceInsideTransaction,
  grantSetAtAuditSequenceInsideTransaction,
} from "./dlv-grant-group1.ts";
import {
  lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction,
  lg3TrustedNow,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import type { DurableGrantEvaluatorAuthority } from "./durable-ledger-types.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

/** Evaluate exactly one read snapshot. Caller owns the transaction and resolves symlinks and case policy before this call. */
export function evaluateCurrentGrantSnapshot(
  database: Database,
  authority: DurableGrantEvaluatorAuthority,
  context: MessageShape<typeof EvaluateGrantRequestSchema>,
  principalActive: boolean,
  evaluatedAtUnixNanos: bigint,
): GrantEvaluationResult {
  const auditSequence = grantAuditSequenceInsideTransaction(database);
  const grants = grantSetAtAuditSequenceInsideTransaction(database, auditSequence).grants;
  return evaluateGrant({
    securityProfile: authority.securityProfile,
    capabilityRegistry: authority.capabilityRegistry,
    localOwnerPrincipalUid: authority.localOwnerPrincipalUid,
    principalActive,
    grants,
    context,
    evaluatedAtUnixNanos,
  });
}

export type GrantEvaluationDryRunRequest = MessageShape<typeof EvaluateGrantRequestSchema>;

function validateLexicalPath(path: string | undefined): void {
  if (path === undefined) return;
  if (!path.startsWith("/") || path !== path.normalize("NFC") || (path.length > 1 && path.endsWith("/"))) {
    throw new DurableLedgerInvariantError("Grant dry-run path is not canonical");
  }
  if (path !== "/" && path.split("/").slice(1).some((segment) => segment === "." || segment === ".." || segment === "")) {
    throw new DurableLedgerInvariantError("Grant dry-run path is not canonical");
  }
}

/** Private, non-wire, write-free Grant preflight; lexical checks are not full path canonicalization or RPC admission. */
export function lg3EvaluateGrantDryRun(
  ctx: lg3Ctx,
  request: GrantEvaluationDryRunRequest,
): MessageShape<typeof EvaluateGrantResponseSchema> {
  validateLexicalPath(request.path);
  const transaction = ctx.database.transaction(() => {
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(
      ctx.database,
      request.principalUid,
      head,
    );
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) {
      throw new DurableLedgerInvariantError("Grant dry-run requires durable Grant evaluator authority");
    }
    const evaluation = evaluateCurrentGrantSnapshot(
      ctx.database,
      authority,
      create(EvaluateGrantRequestSchema, request),
      principal.principal.disabledAt === undefined,
      BigInt(lg3TrustedNow(ctx).getTime()) * 1_000_000n,
    );
    return create(EvaluateGrantResponseSchema, evaluation.response);
  });
  return transaction.deferred();
}

export type GrantAdmissionResult =
  | { readonly case: "allowed"; readonly targetResponse: MessageShape<typeof EvaluateGrantResponseSchema> }
  | { readonly case: "denied"; readonly callerResponse: MessageShape<typeof EvaluateGrantResponseSchema> };

/**
 * Private caller/target preflight, not complete enforcement or public admission.
 * Canonical lexical input is a precondition, checked before any Principal lookup.
 * This operation writes no Grant, Ask, audit, or expiry facts.
 */
export function lg3EvaluateGrantAdmission(
  ctx: lg3Ctx,
  request: GrantEvaluationDryRunRequest,
  actor: { readonly principalUid: string; readonly participantUid: string },
): GrantAdmissionResult {
  validateLexicalPath(request.path);
  const transaction = ctx.database.transaction((): GrantAdmissionResult => {
    const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
    const authority = ctx.grantEvaluatorAuthority;
    if (authority === undefined) {
      throw new DurableLedgerInvariantError("Grant admission requires durable Grant evaluator authority");
    }
    const callerPrincipal = requirePrincipalAuthorizationAtHeadInsideTransaction(
      ctx.database, actor.principalUid, head,
    );
    const participant = readRequired(
      ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema,
    );
    if (participant.deactivatedAt !== undefined || participant.principalUid !== actor.principalUid) {
      throw new DurableLedgerInvariantError("Grant admission actor participant is inactive or ownership is invalid");
    }
    const evaluatedAt = BigInt(lg3TrustedNow(ctx).getTime()) * 1_000_000n;
    const auditSequence = grantAuditSequenceInsideTransaction(ctx.database);
    const grants = grantSetAtAuditSequenceInsideTransaction(ctx.database, auditSequence).grants;
    const sharedInputs = {
      securityProfile: authority.securityProfile,
      capabilityRegistry: authority.capabilityRegistry,
      localOwnerPrincipalUid: authority.localOwnerPrincipalUid,
      grants,
      evaluatedAtUnixNanos: evaluatedAt,
    };
    const callerRequest = create(EvaluateGrantRequestSchema, {
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      capability: "core.grants/1",
      level: GrantLevel.READ,
      ...(request.spaceUid === undefined ? {} : { spaceUid: request.spaceUid }),
    });
    const callerResponse = create(EvaluateGrantResponseSchema, evaluateGrant({
      ...sharedInputs,
      principalActive: callerPrincipal.principal.disabledAt === undefined,
      context: callerRequest,
    }).response);
    if (callerResponse.decision !== GrantDecision.ALLOW) {
      return { case: "denied", callerResponse };
    }
    const targetPrincipal = requirePrincipalAuthorizationAtHeadInsideTransaction(
      ctx.database, request.principalUid, head,
    );
    const targetResponse = create(EvaluateGrantResponseSchema, evaluateGrant({
      ...sharedInputs,
      principalActive: targetPrincipal.principal.disabledAt === undefined,
      context: create(EvaluateGrantRequestSchema, request),
    }).response);
    return { case: "allowed", targetResponse };
  });
  return transaction.deferred();
}
