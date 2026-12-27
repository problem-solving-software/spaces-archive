import { clone, create, toBinary } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import type {
  EvaluateGrantRequest,
  Grant,
  SecurityProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  EvaluateGrantResponse_DenyCause,
  EvaluateGrantResponseSchema,
  GrantDecision,
  GrantLevel,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

export type GrantScopeKind =
  | "hostWide"
  | "spaceUid"
  | "terminalUid"
  | "pathPrefix";

export interface GrantCapabilityDeclaration {
  readonly capability: string;
  readonly grantable: boolean;
  readonly levels: readonly GrantLevel[];
  readonly scopeKinds: readonly GrantScopeKind[];
  readonly defaultDecision: GrantDecision.DENY | GrantDecision.PROMPT;
}

export interface GrantEvaluationInput {
  readonly securityProfile: SecurityProfile;
  readonly capabilityRegistry: readonly GrantCapabilityDeclaration[];
  readonly localOwnerPrincipalUid: string;
  /** Canonical Principal liveness read from the repository-owned authorization snapshot. */
  readonly principalActive: boolean;
  readonly grants: readonly Grant[];
  readonly context: EvaluateGrantRequest;
  /** Unix epoch nanoseconds sampled by the trusted Host clock. */
  readonly evaluatedAtUnixNanos: bigint;
}

export interface GrantEvaluationResult {
  readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
  readonly matchedGrant?: Grant;
}

export interface GrantEvaluatorAuthority {
  readonly securityProfile: SecurityProfile;
  readonly capabilityRegistry: readonly GrantCapabilityDeclaration[];
  readonly localOwnerPrincipalUid: string;
}

const UTF8_ENCODER = new TextEncoder();

function canonicalDeclaration(
  declaration: GrantCapabilityDeclaration,
): GrantCapabilityDeclaration {
  return {
    capability: declaration.capability,
    grantable: declaration.grantable,
    levels: [...new Set(declaration.levels)].sort((left, right) =>
      left - right
    ),
    scopeKinds: [...new Set(declaration.scopeKinds)].sort(),
    defaultDecision: declaration.defaultDecision,
  };
}

export function canonicalGrantCapabilityRegistry(
  registry: readonly GrantCapabilityDeclaration[],
): readonly GrantCapabilityDeclaration[] {
  return registry.map(canonicalDeclaration).sort((left, right) =>
    left.capability < right.capability
      ? -1
      : left.capability > right.capability
      ? 1
      : 0
  );
}

export function canonicalGrantCapabilityRegistryBytes(
  registry: readonly GrantCapabilityDeclaration[],
): Uint8Array {
  return UTF8_ENCODER.encode(
    JSON.stringify(canonicalGrantCapabilityRegistry(registry)),
  );
}

export function canonicalGrantSecurityProfile(
  profile: SecurityProfile,
): SecurityProfile {
  const canonical = clone(SecurityProfileSchema, profile);
  canonical.hardBlockedCapabilities = [
    ...new Set(canonical.hardBlockedCapabilities),
  ].sort();
  canonical.platformSecurityRefs = [
    ...new Set(canonical.platformSecurityRefs),
  ].sort();
  return canonical;
}

export function grantEvaluatorAuthorityRevisionSha256(
  authority: GrantEvaluatorAuthority,
): Uint8Array {
  const profileBytes = toBinary(
    SecurityProfileSchema,
    canonicalGrantSecurityProfile(authority.securityProfile),
    { writeUnknownFields: false },
  );
  const registryBytes = canonicalGrantCapabilityRegistryBytes(
    authority.capabilityRegistry,
  );
  const hash = createHash("sha256");
  hash.update("spaces.v1/grant-evaluator-authority/v1");
  hash.update(Uint8Array.of(0));
  for (
    const component of [
      UTF8_ENCODER.encode(authority.localOwnerPrincipalUid),
      profileBytes,
      registryBytes,
    ]
  ) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

function timestampUnixNanos(
  value: NonNullable<Grant["expiresAt"]>,
): bigint {
  return value.seconds * 1_000_000_000n + BigInt(value.nanos);
}

function matchingScope(grant: Grant, context: EvaluateGrantRequest): boolean {
  switch (grant.scope?.scope.case) {
    case "hostWide":
      return grant.scope.scope.value;
    case "spaceUid":
      return context.spaceUid === grant.scope.scope.value;
    case "terminalUid":
      return context.terminalUid === grant.scope.scope.value;
    case "pathPrefix": {
      const candidate = context.path;
      const prefix = grant.scope.scope.value;
      if (candidate === undefined) return false;
      return candidate === prefix ||
        (prefix === "/"
          ? candidate.startsWith("/")
          : candidate.startsWith(`${prefix}/`));
    }
    default:
      return false;
  }
}

function matchingGrant(
  grant: Grant,
  context: EvaluateGrantRequest,
  evaluatedAtUnixNanos: bigint,
): boolean {
  return grant.revokedAt === undefined &&
    (
      grant.expiresAt === undefined ||
      timestampUnixNanos(grant.expiresAt) > evaluatedAtUnixNanos
    ) &&
    grant.capability === context.capability &&
    grant.principalUid === context.principalUid &&
    (
      grant.participantUid === undefined ||
      grant.participantUid === context.participantUid
    ) &&
    matchingScope(grant, context);
}

function smallestGrant(grants: readonly Grant[]): Grant | undefined {
  return grants.reduce<Grant | undefined>(
    (smallest, grant) =>
      smallest === undefined || grant.grantUid < smallest.grantUid
        ? grant
        : smallest,
    undefined,
  );
}

function response(
  decision: GrantDecision,
  denyCause = EvaluateGrantResponse_DenyCause.UNSPECIFIED,
  matchedGrantUid?: string,
): MessageShape<typeof EvaluateGrantResponseSchema> {
  return create(EvaluateGrantResponseSchema, {
    decision,
    denyCause,
    matchedGrantUid,
  });
}

/**
 * Pure implementation of spec 07 §4.2.
 *
 * Callers own canonical path resolution before invoking this function. An unknown
 * capability or a context outside its closed level/scope declaration fails closed.
 */
export function evaluateGrant(
  input: GrantEvaluationInput,
): GrantEvaluationResult {
  if (
    input.securityProfile.hardBlockedCapabilities.includes(
      input.context.capability,
    )
  ) {
    return {
      response: response(
        GrantDecision.DENY,
        EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
      ),
    };
  }
  const declaration = input.capabilityRegistry.find(
    (candidate) => candidate.capability === input.context.capability,
  );
  const contextScopeKinds: GrantScopeKind[] = [
    ...(input.context.spaceUid === undefined ? [] : ["spaceUid" as const]),
    ...(input.context.terminalUid === undefined
      ? []
      : ["terminalUid" as const]),
    ...(input.context.path === undefined ? [] : ["pathPrefix" as const]),
  ];
  if (
    declaration === undefined ||
    !declaration.grantable ||
    !declaration.levels.includes(input.context.level) ||
    (
      !declaration.scopeKinds.includes("hostWide") &&
      !contextScopeKinds.some((kind) =>
        declaration.scopeKinds.includes(kind)
      )
    )
  ) {
    return {
      response: response(
        GrantDecision.DENY,
        EvaluateGrantResponse_DenyCause.DEFAULT,
      ),
    };
  }

  if (!input.principalActive) {
    return {
      response: response(
        GrantDecision.DENY,
        EvaluateGrantResponse_DenyCause.DEFAULT,
      ),
    };
  }
  if (input.context.principalUid === input.localOwnerPrincipalUid) {
    return { response: response(GrantDecision.ALLOW) };
  }

  const matching = input.grants.filter((grant) =>
    matchingGrant(grant, input.context, input.evaluatedAtUnixNanos)
  );
  const denied = smallestGrant(
    matching.filter((grant) => grant.decision === GrantDecision.DENY),
  );
  if (denied !== undefined) {
    return {
      response: response(
        GrantDecision.DENY,
        EvaluateGrantResponse_DenyCause.EXPLICIT,
        denied.grantUid,
      ),
      matchedGrant: denied,
    };
  }

  const allowed = smallestGrant(
    matching.filter((grant) =>
      grant.decision === GrantDecision.ALLOW &&
      grant.level >= input.context.level
    ),
  );
  if (allowed !== undefined) {
    return {
      response: response(
        GrantDecision.ALLOW,
        EvaluateGrantResponse_DenyCause.UNSPECIFIED,
        allowed.grantUid,
      ),
      matchedGrant: allowed,
    };
  }

  if (
    matching.some((grant) => grant.decision === GrantDecision.PROMPT) ||
    declaration.defaultDecision === GrantDecision.PROMPT
  ) {
    return { response: response(GrantDecision.PROMPT) };
  }
  return {
    response: response(
      GrantDecision.DENY,
      EvaluateGrantResponse_DenyCause.DEFAULT,
    ),
  };
}
