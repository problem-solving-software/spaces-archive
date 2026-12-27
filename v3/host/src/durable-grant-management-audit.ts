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
import type { DeferredGrantExpiryCommit } from "./durable-grant-expiry-materialization.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DurableGrantExpiryResult,
  DurableWorkActor,
  GrantAuditPage,
  GrantAuditPageQuery,
} from "./durable-space-ledger.ts";
import {
  DurableGrantAuditSnapshotUnavailableError,
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { ledgerListGrantAuditPage } from "./dla-grant.ts";
import { appendGrantAuditInsideTransaction } from "./dlo-grant-group1.ts";
import { evaluateCurrentGrantSnapshot } from "./durable-grant-evaluation.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import {
  lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction,
  lg3TrustedNow,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";
import {
  normalizeSQLiteError,
  timestamp,
  requireTypedUID,
} from "./durable-space-ledger-support.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";

export type DurableGrantAuditReadOutcome = (
  | { readonly case: "page"; readonly page: GrantAuditPage }
  | { readonly case: "denied"; readonly denial: GrantDenial }
  | { readonly case: "snapshotUnavailable" }
) & {
  readonly grantExpiry: DurableGrantExpiryResult;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
};

export function listGrantAuditEnforced(
  ctx: lg3Ctx,
  query: GrantAuditPageQuery,
  actor: DurableWorkActor,
  effects: GrantManagementReadEffects,
): DurableGrantAuditReadOutcome {
  requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
  requireTypedUID(actor.participantUid, "prt", "Grant actor participant_uid");
  const commits: DeferredGrantExpiryCommit[] = [];
  const transaction = ctx.database.transaction(
    (): DurableGrantAuditReadOutcome => {
      const head =
        lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
      const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(
        ctx.database,
        actor.principalUid,
        head,
      ).principal;
      const participant = readRequired(
        ctx.database,
        "participants",
        "participant_uid",
        actor.participantUid,
        ParticipantSchema,
      );
      if (
        participant.deactivatedAt !== undefined ||
        participant.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "Grant audit actor participant is inactive or ownership is invalid",
        );
      }
      const authority = ctx.grantEvaluatorAuthority;
      if (authority === undefined)
        throw new DurableLedgerInvariantError(
          "Grant audit requires durable evaluator authority",
        );
      const at = lg3TrustedNow(ctx);
      const expiry = effects.materializeExpiry(
        head.hostUid,
        timestamp(new Date(at.getTime() + 1_000)),
        at,
        commits,
      );
      const context = create(EvaluateGrantRequestSchema, {
        principalUid: actor.principalUid,
        participantUid: actor.participantUid,
        capability: "core.grants/1",
        level: GrantLevel.READ,
      });
      const evaluation = evaluateCurrentGrantSnapshot(
        ctx.database,
        authority,
        context,
        principal.disabledAt === undefined,
        BigInt(at.getTime()) * 1_000_000n,
      );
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
          at,
        );
        return {
          case: "denied",
          grantExpiry: expiry,
          denial: create(GrantDenialSchema, {
            capability: context.capability,
            requestedLevel: context.level,
            decision: evaluation.response.decision,
            denyCause: evaluation.response.denyCause,
          }),
          grantAuditEnvelopes: [...expiry.grantAuditEnvelopes, audit],
        };
      }
      try {
        return {
          case: "page",
          page: ledgerListGrantAuditPage(ctx.database, query),
          grantExpiry: expiry,
          grantAuditEnvelopes: expiry.grantAuditEnvelopes,
        };
      } catch (error) {
        if (error instanceof DurableGrantAuditSnapshotUnavailableError) {
          return {
            case: "snapshotUnavailable",
            grantExpiry: expiry,
            grantAuditEnvelopes: expiry.grantAuditEnvelopes,
          };
        }
        throw error;
      }
    },
  );
  let result: DurableGrantAuditReadOutcome;
  try {
    result = transaction.immediate();
  } catch (error) {
    commits.length = 0;
    throw normalizeSQLiteError(error);
  }
  effects.publishGrantAudit(result.grantAuditEnvelopes);
  for (const commit of commits) effects.publishSpace(commit);
  for (const commit of commits)
    if (commit.attentionSequence !== undefined)
      effects.publishAttention(commit.attentionSequence);
  return result;
}
