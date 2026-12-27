

import type {
  AutonomySession,
  Grant,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  AutonomyLeaseAuthorityError,
  digestParts,
  pathContains,
  requireUid,
  scopeContains,
  timestampNanos,
} from "./z-autonomy-lease-authority-group0.ts";

export function autonomyGrantSetSha256(
  grants: readonly {
    readonly grantUid: string;
    readonly messageSha256: Uint8Array;
  }[],
): Uint8Array {
  return digestParts(
    "spaces.autonomy-grant-set.v1",
    grants.flatMap((grant) => [
      new TextEncoder().encode(grant.grantUid),
      grant.messageSha256,
    ]),
  );
}

export function validateBudgetBinding(session: AutonomySession): void {
  const budgetUid = session.envelope!.budgetUid;
  const binding = session.approvedBudgetBinding;
  if ((budgetUid === undefined) !== (binding === undefined)) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomySession Budget envelope and approved binding differ",
    );
  }
  if (budgetUid !== undefined && binding!.budgetUid !== budgetUid) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomySession approved Budget identity differs",
    );
  }
}

export function validateGrant(
  grant: Grant,
  session: AutonomySession,
  leaseExpiresNanos: bigint,
  sessionExpiresNanos: bigint,
  nowNanos: bigint,
): void {
  requireUid(grant.grantUid, "Grant.grant_uid");
  if (
    grant.decision !== GrantDecision.ALLOW ||
    grant.level === GrantLevel.UNSPECIFIED ||
    grant.principalUid !== session.delegatePrincipalUid ||
    (grant.participantUid !== undefined &&
      grant.participantUid !== session.delegateParticipantUid) ||
    grant.revokedAt !== undefined ||
    (grant.expiresAt !== undefined &&
      (timestampNanos(grant.expiresAt, "Grant.expires_at") <= nowNanos ||
        timestampNanos(grant.expiresAt, "Grant.expires_at") <
          leaseExpiresNanos ||
        timestampNanos(grant.expiresAt, "Grant.expires_at") <
          sessionExpiresNanos))
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease references a non-live or misattributed Grant",
    );
  }
}

export function validateGrantCoverage(
  lease: ExecutionLease,
  grants: readonly Grant[],
): void {
  for (const allowance of lease.authority!.capabilityAllowances) {
    for (const scope of allowance.scopes) {
      if (
        !grants.some((grant) =>
          grant.capability === allowance.capability &&
          grant.level >= allowance.maximumLevel &&
          grant.scope !== undefined &&
          scopeContains(grant.scope, scope)
        )
      ) {
        throw new AutonomyLeaseAuthorityError(
          "ExecutionLease capability lacks exact live Grant coverage",
        );
      }
    }
  }
  for (const path of lease.authority!.workspacePathPrefixes) {
    if (
      !grants.some((grant) =>
        grant.scope?.scope.case === "pathPrefix" &&
        pathContains(grant.scope.scope.value, path)
      )
    ) {
      throw new AutonomyLeaseAuthorityError(
        "ExecutionLease workspace path lacks live Grant coverage",
      );
    }
  }
  if (
    grants.some((grant) =>
      !lease.authority!.capabilityAllowances.some((allowance) =>
        grant.capability === allowance.capability &&
        grant.level >= allowance.maximumLevel &&
        allowance.scopes.some((scope) =>
          grant.scope !== undefined && scopeContains(grant.scope, scope)
        )
      ) &&
      !lease.authority!.workspacePathPrefixes.some((path) =>
        grant.scope?.scope.case === "pathPrefix" &&
        pathContains(grant.scope.scope.value, path)
      )
    )
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease names an unused authorizing Grant",
    );
  }
}
