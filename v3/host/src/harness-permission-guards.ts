import type { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { GrantDecision, GrantLevel, GrantScopeSchema, type Grant } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { DurableWorkActor } from "./durable-space-ledger.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { requirePrincipalAuthorizationAtHeadInsideTransaction } from "./z-dlo-misc-group2-group1.ts";
import { lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { ledgerFindGrant } from "./dla-grant.ts";

export const HARNESS_PERMISSION_CREATE_METHOD = "spaces.v1.HarnessPermissionService/CreateExecutionGrant";
export const HARNESS_PERMISSION_REVOKE_METHOD = "spaces.v1.HarnessPermissionService/RevokeExecutionGrant";
export class HarnessPermissionScopeConflict extends DurableLedgerInvariantError {}
export class HarnessPermissionOwnerRefused extends DurableLedgerInvariantError {}
export class HarnessPermissionUnavailable extends DurableLedgerInvariantError {}
export class HarnessPermissionNotFound extends DurableLedgerInvariantError {}

export function isHarnessExecutionGrant(grant: Pick<Grant, "principalUid" | "capability" | "level" | "decision" | "participantUid" | "scope">, ownerUid: string): boolean {
  return grant.principalUid === ownerUid && grant.capability === "profile.harness" &&
    grant.level === GrantLevel.EXECUTE && grant.decision === GrantDecision.ALLOW &&
    grant.participantUid === undefined && grant.scope?.scope.case === "hostWide" && grant.scope.scope.value;
}

/** Startup posture only; it must not require a session Participant before the first connection. */
export function requireHarnessPermissionAuthority(ctx: lg3Ctx) {
  const authority = ctx.grantEvaluatorAuthority;
  const entry = authority?.capabilityRegistry.find((entry) => entry.capability === "core.grants/1");
  if (!authority || !entry?.grantable || !entry.levels.includes(GrantLevel.READ) ||
    !entry.levels.includes(GrantLevel.WRITE) || !entry.scopeKinds.includes("hostWide") ||
    !entry.scopeKinds.includes("spaceUid") || entry.defaultDecision !== GrantDecision.DENY) {
    throw new HarnessPermissionUnavailable("Harness permission management authority is unavailable");
  }
  return authority;
}

/** Additional profile gate only. Ordinary READ/WRITE management enforcement is still required. */
export function requireHarnessPermissionOwnerInsideTransaction(ctx: lg3Ctx, actor: DurableWorkActor): string {
  if (!ctx.database.inTransaction) throw new DurableLedgerInvariantError("Harness permission requires a transaction");
  const authority = requireHarnessPermissionAuthority(ctx);
  if (actor.principalUid !== authority.localOwnerPrincipalUid) {
    throw new HarnessPermissionOwnerRefused("Harness permission requires an active local owner");
  }
  const head = lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(ctx);
  const principal = requirePrincipalAuthorizationAtHeadInsideTransaction(ctx.database, actor.principalUid, head).principal;
  const participant = readRequired(ctx.database, "participants", "participant_uid", actor.participantUid, ParticipantSchema);
  if (!principal.localOwner || principal.kind !== PrincipalKind.HUMAN || principal.disabledAt !== undefined ||
    participant.deactivatedAt !== undefined || participant.principalUid !== principal.principalUid) {
    throw new HarnessPermissionOwnerRefused("Harness permission requires an active local owner");
  }
  return principal.principalUid;
}

/** Call after expiry materialization, in the same transaction as the ordinary upsert. */
export function requireHarnessCreateNaturalKeyInsideTransaction(database: Database, ownerUid: string): void {
  if (!database.inTransaction) throw new DurableLedgerInvariantError("Harness permission requires a transaction");
  const scope = canonicalProtoBytes(GrantScopeSchema, create(GrantScopeSchema, { scope: { case: "hostWide", value: true } }));
  const row = database.query(`SELECT grant_uid FROM grants WHERE terminal_audit_seq IS NULL
    AND principal_uid = ? AND natural_participant_uid = '' AND capability = 'profile.harness'
    AND scope_kind = 1 AND scope_key = ? AND decision = ?`).get(ownerUid, scope, GrantDecision.ALLOW) as { grant_uid: string } | null;
  if (row === null) return;
  const grant = ledgerFindGrant(database, row.grant_uid);
  if (!grant || !isHarnessExecutionGrant(grant, ownerUid)) {
    throw new HarnessPermissionScopeConflict("Live Grant is outside the harness permission profile");
  }
}

export function requireHarnessRevokeTargetInsideTransaction(database: Database, grantUid: string, ownerUid: string): void {
  if (!database.inTransaction) throw new DurableLedgerInvariantError("Harness permission requires a transaction");
  const grant = ledgerFindGrant(database, grantUid);
  if (!grant || !isHarnessExecutionGrant(grant, ownerUid)) throw new HarnessPermissionNotFound("Grant not found");
}
