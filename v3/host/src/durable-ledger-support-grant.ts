/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";

import type {
  Ask,
  Grant,
  GrantAuditRecord,
  GrantScope,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskOptionSchema,
  AskSchema,
  AskState,
  EvaluateGrantRequestSchema,
  GrantAuditKind,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";

import {
  type GrantCapabilityDeclaration,
} from "./grant-evaluator.ts";

import {
  DurableGrantPromptCapabilityPolicy,
  DurableGrantPromptChoice,
  DurableGrantPromptPolicy,
  DurableLedgerInvariantError,
  GrantOrderKey,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  normalizeAutonomyPath,
} from "./durable-ledger-support-autonomy.ts";
import {
  bytesEqual,
  compareUtf8,
  encodeSequence,
  framedSha256,
  requireTypedUID,
  requireUID,
  sha256,
  timestampScalar,
  unicodeScalars,
} from "./durable-ledger-support-misc.ts";

export interface GrantAuditQueryProjection {
  readonly record: GrantAuditRecord;
  readonly kind: GrantAuditKind;
  readonly occurredSeconds: number;
  readonly occurredNanos: number;
  readonly principalUids: readonly string[];
  readonly capabilities: readonly string[];
  readonly sourceSha256: Uint8Array;
}

export function compareGrantOrderKey(
  left: GrantOrderKey,
  right: GrantOrderKey,
): number {
  return left.createdAuditSequence < right.createdAuditSequence
    ? -1
    : left.createdAuditSequence > right.createdAuditSequence
    ? 1
    : compareUtf8(left.grantUid, right.grantUid);
}

export function autonomyGrantScopeKey(scope: GrantScope): string {
  switch (scope.scope.case) {
    case "hostWide":
      if (scope.scope.value !== true) {
        throw new DurableLedgerInvariantError(
          "autonomy host-wide Grant scope must be true",
        );
      }
      return "host";
    case "spaceUid":
      requireTypedUID(scope.scope.value, "spc", "autonomy Grant Space scope");
      return `space:${scope.scope.value}`;
    case "terminalUid":
      requireUID(scope.scope.value, "autonomy Grant terminal scope");
      return `terminal:${scope.scope.value}`;
    case "pathPrefix":
      return `path:${normalizeAutonomyPath(scope.scope.value)}`;
    default:
      throw new DurableLedgerInvariantError(
        "autonomy Grant scope is unspecified",
      );
  }
}

export function normalizeCreateGrantRequest(
  request: CreateGrantRequest,
): CreateGrantRequest {
  const normalized = clone(CreateGrantRequestSchema, request);
  requireUID(normalized.capability, "CreateGrant capability");
  requireTypedUID(
    normalized.principalUid,
    "pri",
    "CreateGrant principal_uid",
  );
  if (normalized.participantUid !== undefined) {
    requireTypedUID(
      normalized.participantUid,
      "prt",
      "CreateGrant participant_uid",
    );
  }
  if (
    normalized.level === GrantLevel.UNSPECIFIED ||
    normalized.decision === GrantDecision.UNSPECIFIED
  ) {
    throw new DurableLedgerInvariantError(
      "CreateGrant level and decision must be specified",
    );
  }
  if (normalized.scope === undefined) {
    throw new DurableLedgerInvariantError(
      "CreateGrant scope must be specified",
    );
  }
  switch (normalized.scope.scope.case) {
    case "hostWide":
      if (normalized.scope.scope.value !== true) {
        throw new DurableLedgerInvariantError(
          "CreateGrant host-wide scope must be true",
        );
      }
      break;
    case "spaceUid":
      requireTypedUID(
        normalized.scope.scope.value,
        "spc",
        "CreateGrant Space scope",
      );
      break;
    case "terminalUid":
      requireTypedUID(
        normalized.scope.scope.value,
        "trm",
        "CreateGrant Terminal scope",
      );
      break;
    case "pathPrefix":
      throw new DurableLedgerInvariantError(
        "CreateGrant path scope requires an unavailable Host canonicalizer",
      );
    default:
      throw new DurableLedgerInvariantError(
        "CreateGrant scope must be specified",
      );
  }
  if (normalized.expiresAt !== undefined) {
    timestampScalar(normalized.expiresAt, "CreateGrant expires_at");
  }
  return normalized;
}

export function grantScopeKind(scope: GrantScope):
  GrantCapabilityDeclaration["scopeKinds"][number] {
  switch (scope.scope.case) {
    case "hostWide":
    case "spaceUid":
    case "terminalUid":
    case "pathPrefix":
      return scope.scope.case;
    default:
      throw new DurableLedgerInvariantError("Grant scope is unspecified");
  }
}

export const DURABLE_GRANT_PROMPT_CHOICES = [
  "allow_once",
  "allow_time_window",
  "allow_always",
  "deny_once",
  "deny_always",
] as const satisfies readonly DurableGrantPromptChoice[];

export function isDurableGrantPromptChoice(
  value: string,
): value is DurableGrantPromptChoice {
  return (DURABLE_GRANT_PROMPT_CHOICES as readonly string[]).includes(value);
}

export function isDurableGrantPromptOutcome(
  value: string,
): value is DurableGrantPromptChoice | "expired" {
  return value === "expired" || isDurableGrantPromptChoice(value);
}

export function grantScopeForEvaluationContext(
  context: MessageShape<typeof EvaluateGrantRequestSchema>,
): GrantScope {
  if (context.path !== undefined) {
    return create(GrantScopeSchema, {
      scope: { case: "pathPrefix", value: context.path },
    });
  }
  if (context.terminalUid !== undefined) {
    return create(GrantScopeSchema, {
      scope: { case: "terminalUid", value: context.terminalUid },
    });
  }
  if (context.spaceUid !== undefined) {
    return create(GrantScopeSchema, {
      scope: { case: "spaceUid", value: context.spaceUid },
    });
  }
  return create(GrantScopeSchema, {
    scope: { case: "hostWide", value: true },
  });
}

export function grantPromptRaisedAsk(ask: Ask): Ask {
  const raised = clone(AskSchema, ask);
  raised.state = AskState.PENDING;
  raised.resolution = undefined;
  return raised;
}

export function workGrantPromptOptions(): MessageShape<typeof AskOptionSchema>[] {
  return [
    create(AskOptionSchema, {
      optionKey: "allow_once",
      label: "Allow once",
      description: "Retry only this exact pending action.",
    }),
    create(AskOptionSchema, {
      optionKey: "allow_time_window",
      label: "Allow for a while",
      description: "Allow matching actions for a bounded time window.",
    }),
    create(AskOptionSchema, {
      optionKey: "allow_always",
      label: "Always allow",
      description: "Persist an allow Grant without an expiry.",
    }),
    create(AskOptionSchema, {
      optionKey: "deny_once",
      label: "Deny once",
      description: "Refuse only this exact pending action.",
      destructive: true,
    }),
    create(AskOptionSchema, {
      optionKey: "deny_always",
      label: "Always deny",
      description: "Persist a deny Grant for matching actions.",
      destructive: true,
    }),
  ];
}

export function workGrantPromptKeySha256(
  context: MessageShape<typeof EvaluateGrantRequestSchema>,
  contextSha256: Uint8Array,
): Uint8Array {
  return framedSha256(
    "spaces.v1/grant-prompt-key/1",
    [
      UTF8_ENCODER.encode(context.principalUid),
      UTF8_ENCODER.encode(context.participantUid ?? ""),
      UTF8_ENCODER.encode(context.capability),
      encodeSequence(BigInt(context.level)),
      UTF8_ENCODER.encode(context.spaceUid ?? ""),
      UTF8_ENCODER.encode(context.terminalUid ?? ""),
      UTF8_ENCODER.encode(context.path ?? ""),
      contextSha256,
    ],
  );
}

export function canonicalGrantPromptCapabilityPolicies(
  capabilities: readonly DurableGrantPromptCapabilityPolicy[],
): readonly DurableGrantPromptCapabilityPolicy[] {
  const choiceOrder = new Map(
    DURABLE_GRANT_PROMPT_CHOICES.map((choice, index) => [choice, index]),
  );
  const canonical = capabilities.map((entry) => {
    const capability = entry.capability.trim();
    const description = entry.description.trim();
    const stepUpEntries = Object.entries(
      entry.userPresenceRequiredLevelsByChoice,
    ) as Array<[DurableGrantPromptChoice, readonly GrantLevel[]]>;
    if (
      capability.length === 0 ||
      capability !== entry.capability ||
      description.length === 0 ||
      description !== entry.description ||
      unicodeScalars(description) > 200 ||
      !Number.isSafeInteger(entry.timeoutMs) ||
      entry.timeoutMs <= 0 ||
      !Number.isSafeInteger(entry.defaultValidForMs) ||
      entry.defaultValidForMs <= 0 ||
      !Number.isSafeInteger(entry.maximumValidForMs) ||
      entry.maximumValidForMs < entry.defaultValidForMs ||
      stepUpEntries.some(([choice, levels]) =>
        !choiceOrder.has(choice) ||
        levels.length === 0 ||
        levels.some((level) =>
          level < GrantLevel.READ || level > GrantLevel.EXECUTE
        ) ||
        new Set(levels).size !== levels.length
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant prompt capability policy is invalid",
      );
    }
    stepUpEntries.sort(([left], [right]) =>
      choiceOrder.get(left)! - choiceOrder.get(right)!
    );
    const userPresenceRequiredLevelsByChoice = Object.fromEntries(
      stepUpEntries.map(([choice, levels]) => [
        choice,
        [...levels].sort((left, right) => left - right),
      ]),
    ) as Partial<
      Record<DurableGrantPromptChoice, readonly GrantLevel[]>
    >;
    return {
      capability,
      description,
      timeoutMs: entry.timeoutMs,
      defaultValidForMs: entry.defaultValidForMs,
      maximumValidForMs: entry.maximumValidForMs,
      userPresenceRequiredLevelsByChoice,
    } satisfies DurableGrantPromptCapabilityPolicy;
  });
  canonical.sort((left, right) =>
    compareUtf8(left.capability, right.capability)
  );
  if (
    canonical.length === 0 ||
    new Set(canonical.map((entry) => entry.capability)).size !==
      canonical.length
  ) {
    throw new DurableLedgerInvariantError(
      "Grant prompt policy capabilities are invalid",
    );
  }
  return canonical;
}

export function canonicalGrantPromptPolicyPayloadBytes(
  capabilities: readonly DurableGrantPromptCapabilityPolicy[],
): Uint8Array {
  return UTF8_ENCODER.encode(JSON.stringify({
    version: 1,
    capabilities: capabilities.map((entry) => ({
      capability: entry.capability,
      description: entry.description,
      timeout_ms: entry.timeoutMs,
      default_valid_for_ms: entry.defaultValidForMs,
      maximum_valid_for_ms: entry.maximumValidForMs,
      user_presence_required_levels_by_choice:
        Object.fromEntries(
          DURABLE_GRANT_PROMPT_CHOICES.flatMap((choice) => {
            const levels =
              entry.userPresenceRequiredLevelsByChoice[choice];
            return levels === undefined ? [] : [[choice, [...levels]]];
          }),
        ),
    })),
  }));
}

export function grantPromptPolicyRevisionSha256(
  capabilities: readonly DurableGrantPromptCapabilityPolicy[],
): Uint8Array {
  const canonical = canonicalGrantPromptCapabilityPolicies(capabilities);
  return sha256(canonicalGrantPromptPolicyPayloadBytes(canonical));
}

export function canonicalGrantPromptPolicy(
  input: DurableGrantPromptPolicy,
): DurableGrantPromptPolicy {
  const capabilities = canonicalGrantPromptCapabilityPolicies(
    input.capabilities,
  );
  const revisionSha256 = sha256(
    canonicalGrantPromptPolicyPayloadBytes(capabilities),
  );
  if (
    input.revisionSha256.byteLength !== 32 ||
    !bytesEqual(input.revisionSha256, revisionSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "Grant prompt policy revision digest is invalid",
    );
  }
  return {
    capabilities,
    revisionSha256,
  };
}

export function canonicalGrantPromptPolicyBytes(
  policy: DurableGrantPromptPolicy,
): Uint8Array {
  return canonicalGrantPromptPolicyPayloadBytes(policy.capabilities);
}

export function grantScopeKindCode(scope: GrantScope): 1 | 2 | 3 | 4 {
  switch (scope.scope.case) {
    case "hostWide":
      return 1;
    case "spaceUid":
      return 2;
    case "terminalUid":
      return 3;
    case "pathPrefix":
      return 4;
    default:
      throw new DurableLedgerInvariantError("Grant scope is unspecified");
  }
}

export function sameGrantCreationLineage(left: Grant, right: Grant): boolean {
  const normalizedLeft = clone(GrantSchema, left);
  const normalizedRight = clone(GrantSchema, right);
  normalizedLeft.level = GrantLevel.UNSPECIFIED;
  normalizedRight.level = GrantLevel.UNSPECIFIED;
  normalizedLeft.expiresAt = undefined;
  normalizedRight.expiresAt = undefined;
  return equals(GrantSchema, normalizedLeft, normalizedRight);
}

export function sameGrantBeforeRevocation(left: Grant, right: Grant): boolean {
  const normalizedRight = clone(GrantSchema, right);
  normalizedRight.revokedAt = undefined;
  normalizedRight.revokedByPrincipalUid = undefined;
  return left.revokedAt === undefined &&
    left.revokedByPrincipalUid === undefined &&
    equals(GrantSchema, left, normalizedRight);
}

export function autonomyGrantScopeContains(
  covering: GrantScope,
  requested: GrantScope,
): boolean {
  if (covering.scope.case === "hostWide") {
    return covering.scope.value === true;
  }
  if (covering.scope.case !== requested.scope.case) return false;
  if (covering.scope.case === "pathPrefix") {
    const prefix = normalizeAutonomyPath(covering.scope.value);
    const candidate = normalizeAutonomyPath(requested.scope.value as string);
    return candidate === prefix || candidate.startsWith(`${prefix}/`);
  }
  return covering.scope.value === requested.scope.value;
}
