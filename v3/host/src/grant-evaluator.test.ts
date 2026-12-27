import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  GrantSchema,
  GrantScopeSchema,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  evaluateGrant,
  grantEvaluatorAuthorityRevisionSha256,
  type GrantCapabilityDeclaration,
} from "./grant-evaluator.ts";

const declaration: GrantCapabilityDeclaration = {
  capability: "profile.work/1",
  grantable: true,
  levels: [GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE],
  scopeKinds: ["hostWide", "spaceUid"],
  defaultDecision: GrantDecision.DENY,
};

function grant(input: {
  uid: string;
  decision: GrantDecision;
  level?: GrantLevel;
  principal?: string;
  participant?: string;
  space?: string;
  expiresAtSeconds?: bigint;
  revoked?: boolean;
}) {
  return create(GrantSchema, {
    grantUid: input.uid,
    capability: declaration.capability,
    level: input.level ?? GrantLevel.READ,
    decision: input.decision,
    principalUid: input.principal ?? "pri_worker",
    participantUid: input.participant,
    scope: create(GrantScopeSchema, {
      scope: input.space === undefined
        ? { case: "hostWide", value: true }
        : { case: "spaceUid", value: input.space },
    }),
    createdAt: create(TimestampSchema, { seconds: 1n }),
    createdByPrincipalUid: "pri_owner",
    revokedAt: input.revoked
      ? create(TimestampSchema, { seconds: 2n })
      : undefined,
    expiresAt: input.expiresAtSeconds === undefined
      ? undefined
      : create(TimestampSchema, { seconds: input.expiresAtSeconds }),
  });
}

function evaluate(input: {
  grants?: ReturnType<typeof grant>[];
  principal?: string;
  participant?: string;
  level?: GrantLevel;
  space?: string;
  hardBlocked?: boolean;
  principalActive?: boolean;
  defaultDecision?: GrantDecision.DENY | GrantDecision.PROMPT;
  evaluatedAtSeconds?: bigint;
}) {
  return evaluateGrant({
    securityProfile: create(SecurityProfileSchema, {
      profileRef: "sandboxed",
      displayName: "Sandboxed",
      hardBlockedCapabilities: input.hardBlocked
        ? [declaration.capability]
        : [],
      sandboxRequired: true,
    }),
    capabilityRegistry: [{
      ...declaration,
      defaultDecision: input.defaultDecision ?? GrantDecision.DENY,
    }],
    localOwnerPrincipalUid: "pri_owner",
    principalActive: input.principalActive ?? true,
    grants: input.grants ?? [],
    context: create(EvaluateGrantRequestSchema, {
      principalUid: input.principal ?? "pri_worker",
      participantUid: input.participant ?? "prt_worker",
      capability: declaration.capability,
      level: input.level ?? GrantLevel.EXECUTE,
      spaceUid: input.space ?? "spc_alpha",
    }),
    evaluatedAtUnixNanos:
      (input.evaluatedAtSeconds ?? 10n) * 1_000_000_000n,
  });
}

describe("spec-07 Grant evaluator", () => {
  test("authority revision canonicalizes set-like profile and registry order", () => {
    const first = grantEvaluatorAuthorityRevisionSha256({
      localOwnerPrincipalUid: "pri_owner",
      securityProfile: create(SecurityProfileSchema, {
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        hardBlockedCapabilities: ["host.shell", "host.network"],
        platformSecurityRefs: ["seatbelt", "keychain"],
      }),
      capabilityRegistry: [{
        ...declaration,
        levels: [GrantLevel.EXECUTE, GrantLevel.READ, GrantLevel.WRITE],
        scopeKinds: ["spaceUid", "hostWide"],
      }],
    });
    const reordered = grantEvaluatorAuthorityRevisionSha256({
      localOwnerPrincipalUid: "pri_owner",
      securityProfile: create(SecurityProfileSchema, {
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        hardBlockedCapabilities: ["host.network", "host.shell"],
        platformSecurityRefs: ["keychain", "seatbelt"],
      }),
      capabilityRegistry: [declaration],
    });
    expect(first).toEqual(reordered);
    expect(grantEvaluatorAuthorityRevisionSha256({
      localOwnerPrincipalUid: "pri_other",
      securityProfile: create(SecurityProfileSchema, {
        profileRef: "sandboxed",
        displayName: "Sandboxed",
        hardBlockedCapabilities: ["host.network", "host.shell"],
        platformSecurityRefs: ["keychain", "seatbelt"],
      }),
      capabilityRegistry: [declaration],
    })).not.toEqual(first);
  });

  test("hard block precedes even the local-owner bypass", () => {
    const result = evaluate({ principal: "pri_owner", hardBlocked: true });
    expect(result.response.decision).toBe(GrantDecision.DENY);
    expect(result.response.denyCause).toBe(
      EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
    );
  });

  test("a disabled Principal defaults to DENY before owner bypass or Grants", () => {
    for (const principal of ["pri_owner", "pri_worker"]) {
      const result = evaluate({
        principal,
        principalActive: false,
        grants: [grant({
          uid: "grt_allow",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          principal,
        })],
      });
      expect(result.response.decision).toBe(GrantDecision.DENY);
      expect(result.response.denyCause).toBe(
        EvaluateGrantResponse_DenyCause.DEFAULT,
      );
      expect(result.response.matchedGrantUid).toBeUndefined();
    }
  });

  test("local owner bypasses an otherwise default-denied capability", () => {
    expect(evaluate({ principal: "pri_owner" }).response.decision).toBe(
      GrantDecision.ALLOW,
    );
  });

  test("smallest matching DENY defeats ALLOW at every requested level", () => {
    const result = evaluate({
      grants: [
        grant({
          uid: "grt_z_allow",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
        }),
        grant({
          uid: "grt_z_deny",
          decision: GrantDecision.DENY,
          level: GrantLevel.READ,
        }),
        grant({
          uid: "grt_a_deny",
          decision: GrantDecision.DENY,
          level: GrantLevel.READ,
        }),
      ],
    });
    expect(result.response.decision).toBe(GrantDecision.DENY);
    expect(result.response.denyCause).toBe(
      EvaluateGrantResponse_DenyCause.EXPLICIT,
    );
    expect(result.response.matchedGrantUid).toBe("grt_a_deny");
  });

  test("ALLOW must cover level, participant, and scope", () => {
    const result = evaluate({
      grants: [
        grant({
          uid: "grt_read",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.READ,
        }),
        grant({
          uid: "grt_other_participant",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          participant: "prt_other",
        }),
        grant({
          uid: "grt_other_space",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          space: "spc_other",
        }),
        grant({
          uid: "grt_covering",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          space: "spc_alpha",
        }),
      ],
    });
    expect(result.response.decision).toBe(GrantDecision.ALLOW);
    expect(result.response.matchedGrantUid).toBe("grt_covering");
  });

  test("expiry equality is dead and revoked grants never match", () => {
    const result = evaluate({
      grants: [
        grant({
          uid: "grt_equal_expiry",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          expiresAtSeconds: 10n,
        }),
        grant({
          uid: "grt_revoked",
          decision: GrantDecision.ALLOW,
          level: GrantLevel.EXECUTE,
          revoked: true,
        }),
      ],
      evaluatedAtSeconds: 10n,
    });
    expect(result.response.decision).toBe(GrantDecision.DENY);
    expect(result.response.denyCause).toBe(
      EvaluateGrantResponse_DenyCause.DEFAULT,
    );
  });

  test("matching PROMPT and registry-default PROMPT are deterministic", () => {
    expect(evaluate({
      grants: [grant({
        uid: "grt_prompt",
        decision: GrantDecision.PROMPT,
      })],
    }).response.decision).toBe(GrantDecision.PROMPT);
    expect(evaluate({
      defaultDecision: GrantDecision.PROMPT,
    }).response.decision).toBe(GrantDecision.PROMPT);
  });

  test("path-prefix matching is segment-boundary exact and context-safe", () => {
    const pathDeclaration: GrantCapabilityDeclaration = {
      capability: "host.files",
      grantable: true,
      levels: [GrantLevel.READ],
      scopeKinds: ["hostWide", "pathPrefix"],
      defaultDecision: GrantDecision.DENY,
    };
    const pathGrant = create(GrantSchema, {
      grantUid: "grt_path",
      capability: "host.files",
      level: GrantLevel.READ,
      decision: GrantDecision.ALLOW,
      principalUid: "pri_worker",
      scope: create(GrantScopeSchema, {
        scope: { case: "pathPrefix", value: "/workspace/app" },
      }),
      createdAt: create(TimestampSchema, { seconds: 1n }),
      createdByPrincipalUid: "pri_owner",
    });
    const input = {
      securityProfile: create(SecurityProfileSchema),
      capabilityRegistry: [pathDeclaration],
      localOwnerPrincipalUid: "pri_owner",
      principalActive: true,
      grants: [pathGrant],
      evaluatedAtUnixNanos: 0n,
    };
    expect(evaluateGrant({
      ...input,
      context: create(EvaluateGrantRequestSchema, {
        principalUid: "pri_worker",
        capability: "host.files",
        level: GrantLevel.READ,
        path: "/workspace/app/file.txt",
      }),
    }).response.decision).toBe(GrantDecision.ALLOW);
    for (const path of ["/workspace/application", undefined]) {
      expect(evaluateGrant({
        ...input,
        context: create(EvaluateGrantRequestSchema, {
          principalUid: "pri_worker",
          capability: "host.files",
          level: GrantLevel.READ,
          path,
        }),
      }).response.decision).toBe(GrantDecision.DENY);
    }
  });

  test("unknown capability and unsupported context fail closed", () => {
    const result = evaluateGrant({
      securityProfile: create(SecurityProfileSchema),
      capabilityRegistry: [declaration],
      localOwnerPrincipalUid: "pri_owner",
      principalActive: true,
      grants: [],
      context: create(EvaluateGrantRequestSchema, {
        principalUid: "pri_worker",
        capability: "unknown.capability/1",
        level: GrantLevel.EXECUTE,
        terminalUid: "trm_alpha",
      }),
      evaluatedAtUnixNanos: 0n,
    });
    expect(result.response.decision).toBe(GrantDecision.DENY);
    expect(result.response.denyCause).toBe(
      EvaluateGrantResponse_DenyCause.DEFAULT,
    );
  });

  test("hard block precedes registry declaration validation", () => {
    const result = evaluateGrant({
      securityProfile: create(SecurityProfileSchema, {
        hardBlockedCapabilities: ["unknown.capability/1"],
      }),
      capabilityRegistry: [declaration],
      localOwnerPrincipalUid: "pri_owner",
      principalActive: true,
      grants: [],
      context: create(EvaluateGrantRequestSchema, {
        principalUid: "pri_worker",
        capability: "unknown.capability/1",
        level: GrantLevel.EXECUTE,
        terminalUid: "trm_alpha",
      }),
      evaluatedAtUnixNanos: 0n,
    });
    expect(result.response.decision).toBe(GrantDecision.DENY);
    expect(result.response.denyCause).toBe(
      EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
    );
  });
});
