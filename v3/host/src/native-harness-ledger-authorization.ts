import { create } from "@bufbuild/protobuf";
import {
  EvaluateGrantRequestSchema,
  GrantDecision,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { evaluateGrant } from "./grant-evaluator.ts";
import { createNativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";
import type { NativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";

export function createNativeHarnessProductionAuthorization(options: {
  readonly repository: DurableSpaceLedgerRepository;
  readonly security: import("./durable-host-security.ts").DurableHostSecurityStore;
  readonly ownerPrincipalUid: string;
}): { readonly coordinator: DurablePrincipalAuthorizationCoordinator; readonly authorization: NativeHarnessAuthorizationAdapter } {
  const coordinator = new DurablePrincipalAuthorizationCoordinator(options.security, options.repository);
  return {
    coordinator,
    authorization: createNativeHarnessLedgerAuthorization({
      repository: options.repository,
      coordinator,
      ownerPrincipalUid: options.ownerPrincipalUid,
    }),
  };
}

/** Builds the live profile.harness evaluator from the repository's current Grant projection. */
export function createNativeHarnessLedgerAuthorization(options: {
  readonly repository: DurableSpaceLedgerRepository;
  readonly coordinator: DurablePrincipalAuthorizationCoordinator;
  readonly ownerPrincipalUid: string;
}): NativeHarnessAuthorizationAdapter {
  const boundGrantUids = new Set<string>();
  const adapter = createNativeHarnessAuthorizationAdapter({
    ownerPrincipalUid: options.ownerPrincipalUid,
    evaluate: (request) => {
      if (!options.coordinator.ready()) return { grant: "deny" as const };
      const principal = options.coordinator.findAuthoritativePrincipal(request.principalUid);
      if (principal === undefined || principal.disabledAt !== undefined) return { grant: "deny" as const };
      const grants = listGrantSnapshot(options.repository, request.principalUid, false);
      const result = evaluateGrant({
        securityProfile: options.repository.grantSecurityProfile(),
        capabilityRegistry: [{
          capability: "profile.harness",
          grantable: true,
          levels: [GrantLevel.READ, GrantLevel.EXECUTE],
          scopeKinds: ["hostWide"],
          defaultDecision: GrantDecision.DENY,
        }],
        // Require an explicit live Grant even for the local owner; the generic
        // evaluator's owner shortcut is intentionally suppressed here.
        localOwnerPrincipalUid: "",
        principalActive: true,
        grants,
        context: create(EvaluateGrantRequestSchema, {
          principalUid: request.principalUid,
          capability: "profile.harness",
          level: GrantLevel.EXECUTE,
        }),
        evaluatedAtUnixNanos: BigInt(Date.now()) * 1_000_000n,
      });
      const grantUid = result.response.matchedGrantUid;
      if (result.response.decision !== GrantDecision.ALLOW || typeof grantUid !== "string" || grantUid.length === 0) {
        return { grant: "deny" as const };
      }
      boundGrantUids.add(grantUid);
      return { grant: "allow" as const, governingGrantUid: grantUid };
    },
    subscribeCutoffs: (onCutoff) => options.repository.observeGrantAuditCommits(() => {
      const grants = listGrantSnapshot(options.repository, undefined, true);
      const now = Date.now();
      for (const grant of grants) {
        if (!boundGrantUids.has(grant.grantUid)) continue;
        const expired = grant.expiresAt !== undefined &&
          Number(grant.expiresAt.seconds) * 1000 + Math.floor(grant.expiresAt.nanos / 1_000_000) <= now;
        if (grant.revokedAt !== undefined || expired || grant.decision !== GrantDecision.ALLOW) onCutoff(grant.grantUid);
      }
    }),
  });
  return adapter;
}

function listGrantSnapshot(
  repository: DurableSpaceLedgerRepository,
  principalUid: string | undefined,
  includeRevoked: boolean,
) {
  const grants = [] as ReturnType<DurableSpaceLedgerRepository["listGrantPage"]>["grants"] extends readonly (infer Grant)[] ? Grant[] : never[];
  let after: ReturnType<DurableSpaceLedgerRepository["listGrantPage"]>["next"];
  let snapshotSequence: bigint | undefined;
  do {
    const page = repository.listGrantPage({
      decisions: [GrantDecision.ALLOW, GrantDecision.DENY, GrantDecision.PROMPT],
      includeRevoked,
      limit: 1_000,
      ...(principalUid === undefined ? {} : { principalUid }),
      ...(after === undefined ? {} : { after }),
      ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
    });
    snapshotSequence ??= page.snapshotSequence;
    grants.push(...page.grants);
    after = page.next;
  } while (after !== undefined);
  return grants;
}
