/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Grant,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GrantAuditEventSchema,
  GrantExpiredSchema,
  GrantRevokedSchema,
  GrantDecision,
  GrantLevel,
  GrantSchema,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalGrantCapabilityRegistryBytes,
} from "./grant-evaluator.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";

import {
  bytesEqual,
  decodeSequence,
  encodeSequence,
  requireTypedUID,
  sha256,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableGrantAuditEventFrameCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  insertGrantAuditQueryProjectionInsideTransaction,
  grantAuditQueryProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  requireGrantAuditQueryRecordFrameCapacity,
} from "./durable-space-ledger-board.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableGrantPromptPolicy,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";

import {
  DurableGrantEvaluatorAuthority,
} from "./durable-space-ledger.ts";
import {
  requireAutonomySessionReadFrameCapacity,
} from "./dlo-misc.ts";

export function pinGrantPromptPolicy(
  database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantPromptPolicy: DurableGrantPromptPolicy | undefined,
  grantPromptPolicyBytes: Uint8Array | undefined): void {
  const row = database.query(
    `SELECT policy, revision_sha256
     FROM grant_prompt_policy_authority WHERE singleton = 1`).get() as {
    policy: SQLiteBlob;
    revision_sha256: SQLiteBlob;
  } | null;
  const promptCount = (
    database.query(
      "SELECT COUNT(*) AS count FROM grant_prompt_asks").get() as { count: number }
  ).count;
  const policy = grantPromptPolicy;
  const policyBytes = grantPromptPolicyBytes;
  if (policy === undefined || policyBytes === undefined) {
    if (row !== null || promptCount !== 0) {
      throw new DurableLedgerInvariantError(
        "stored Grant prompt policy requires exact runtime configuration");
    }
    return;
  }
  if (grantEvaluatorAuthority === undefined) {
    throw new DurableLedgerInvariantError(
      "Grant prompt policy requires durable Grant evaluator authority");
  }
  const declared = new Set(
    grantEvaluatorAuthority.capabilityRegistry
      .filter((entry) => entry.grantable)
      .map((entry) => entry.capability));
  const configured = new Set(
    policy.capabilities.map((entry) => entry.capability));
  if (
    declared.size !== configured.size ||
    [...declared].some((capability) => !configured.has(capability))
  ) {
    throw new DurableLedgerInvariantError(
      "Grant prompt policy must cover every grantable capability exactly");
  }
  for (const configuredCapability of policy.capabilities) {
    const declaration =
      grantEvaluatorAuthority.capabilityRegistry.find((entry) =>
        entry.capability === configuredCapability.capability
      )!;
    if (
      Object.values(
        configuredCapability.userPresenceRequiredLevelsByChoice).some((levels) =>
        levels.some((level) => !declaration.levels.includes(level))
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant prompt step-up policy names an undeclared level");
    }
  }
  if (row === null) {
    if (promptCount !== 0) {
      throw new DurableLedgerInvariantError(
        "Grant prompts lost their durable policy authority");
    }
    database.query(
      `INSERT INTO grant_prompt_policy_authority(
         singleton, policy, revision_sha256
       ) VALUES (1, ?, ?)`).run(policyBytes, policy.revisionSha256);
    return;
  }
  if (
    !bytesEqual(row.policy, policyBytes) ||
    !bytesEqual(row.revision_sha256, policy.revisionSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "Grant prompt runtime policy differs from durable authority");
  }
}

export function requireLiveGrantTerminalFrameCapacity(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  grant: Grant): void {
  if (
    grantAuditEventMaxFrameBytes === undefined ||
    grant.revokedAt !== undefined
  ) {
    return;
  }
  const maximumTimestamp = create(TimestampSchema, {
    seconds: 253_402_300_799n,
    nanos: 999_999_999,
  });
  const maximumPrincipalUid =
    "pri_018f0000000070008000000000000000";
  const maximumParticipantUid =
    "prt_018f0000000070008000000000000000";
  const revoked = clone(GrantSchema, grant);
  revoked.revokedAt = clone(TimestampSchema, maximumTimestamp);
  revoked.revokedByPrincipalUid = maximumPrincipalUid;
  const candidates = [
    {
      event: create(GrantAuditEventSchema, {
        kind: {
          case: "grantRevoked",
          value: create(GrantRevokedSchema, { grant: revoked }),
        },
      }),
      actorPrincipalUid: maximumPrincipalUid,
      participantUid: maximumParticipantUid,
    },
    {
      event: create(GrantAuditEventSchema, {
        kind: {
          case: "grantExpired",
          value: create(GrantExpiredSchema, { grant }),
        },
      }),
      actorPrincipalUid: undefined,
      participantUid: undefined,
    },
  ] as const;
  for (const candidate of candidates) {
    const envelope = create(EventEnvelopeSchema, {
      stream: {
        scopeUid: "host_018f0000000070008000000000000000",
        kind: StreamKind.GRANT_AUDIT,
      },
      seq: MAX_ASSIGNABLE_SEQUENCE,
      emittedAt: clone(TimestampSchema, maximumTimestamp),
      ...(candidate.participantUid === undefined
        ? {}
        : { participantUid: candidate.participantUid }),
      event: { case: "grantAudit", value: candidate.event },
    });
    requireGrantAuditEventFrameCapacity(grantAuditEventMaxFrameBytes, envelope);
    requireGrantAuditQueryRecordFrameCapacity(grantAuditEventMaxFrameBytes, 
      grantAuditQueryProjectionInsideTransaction(database, 
        envelope,
        candidate.actorPrincipalUid).record);
  }
}

export function requireGrantAuditEventFrameCapacity(
  grantAuditEventMaxFrameBytes: number | undefined,
  envelope: EventEnvelope): void {
  const maximum = grantAuditEventMaxFrameBytes;
  if (maximum === undefined) return;
  const actual = protoJsonStreamEventFrameByteLength(envelope);
  if (actual > maximum) {
    throw new DurableGrantAuditEventFrameCapacityError(actual, maximum);
  }
}

export function appendGrantAuditInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  hostUid: string,
  event: MessageShape<typeof GrantAuditEventSchema>,
  actorPrincipalUid: string | undefined,
  actorParticipantUid: string | undefined,
  at: Date): EventEnvelope {
  let head = database.query(
    "SELECT host_uid, last_seq FROM grant_audit_heads WHERE singleton = 1").get() as { host_uid: string; last_seq: SQLiteBlob } | null;
  if (head === null) {
    database.query(
      "INSERT INTO grant_audit_heads(singleton, host_uid, last_seq) VALUES (1, ?, ?)").run(hostUid, ZERO_SEQUENCE);
    head = { host_uid: hostUid, last_seq: ZERO_SEQUENCE };
  }
  if (head.host_uid !== hostUid) {
    throw new DurableLedgerInvariantError(
      "Grant audit Host identity changed");
  }
  const sequence = decodeSequence(head.last_seq) + 1n;
  if (sequence > MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError(
      "Grant audit sequence is exhausted");
  }
  const autonomySession =
    event.kind.case === "autonomySessionStarted" ||
      event.kind.case === "autonomySessionEnded" ||
      event.kind.case === "autonomySessionActivityRecorded"
      ? event.kind.value.session
      : undefined;
  if (autonomySession !== undefined) {
    requireAutonomySessionReadFrameCapacity(database, grantAuditEventMaxFrameBytes, autonomySession);
  }
  const liveGrant =
    event.kind.case === "grantCreated" ||
      event.kind.case === "grantUpdated"
      ? event.kind.value.grant
      : undefined;
  if (liveGrant !== undefined && liveGrant.revokedAt === undefined) {
    requireLiveGrantTerminalFrameCapacity(database, grantAuditEventMaxFrameBytes, liveGrant);
  }
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: hostUid, kind: StreamKind.GRANT_AUDIT },
    seq: sequence,
    emittedAt: timestamp(at),
    ...(actorParticipantUid === undefined
      ? {}
      : { participantUid: actorParticipantUid }),
    event: { case: "grantAudit", value: event },
  });
  requireGrantAuditEventFrameCapacity(grantAuditEventMaxFrameBytes, envelope);
  const bytes = canonicalProtoBytes(EventEnvelopeSchema, envelope);
  database.query(
    `INSERT INTO grant_audit_records(
       seq, envelope, actor_principal_uid, envelope_sha256
     ) VALUES (?, ?, ?, ?)`).run(
    encodeSequence(sequence),
    bytes,
    actorPrincipalUid ?? null,
    sha256(bytes));
  const projection = grantAuditQueryProjectionInsideTransaction(database, 
    envelope,
    actorPrincipalUid);
  requireGrantAuditQueryRecordFrameCapacity(grantAuditEventMaxFrameBytes, projection.record);
  insertGrantAuditQueryProjectionInsideTransaction(database, projection);
  database.query(
    "UPDATE grant_audit_heads SET last_seq = ? WHERE singleton = 1").run(encodeSequence(sequence));
  return envelope;
}

export function pinGrantEvaluatorAuthority(
  database: Database,
  grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined,
  grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined): void {
  const row = database.query(
    `SELECT local_owner_principal_uid, security_profile,
            capability_registry, revision_sha256
     FROM grant_evaluator_authority WHERE singleton = 1`).get() as {
    local_owner_principal_uid: string;
    security_profile: SQLiteBlob;
    capability_registry: SQLiteBlob;
    revision_sha256: SQLiteBlob;
  } | null;
  const evidenceCount = (
    database.query(
      "SELECT COUNT(*) AS count FROM work_start_eligibility").get() as { count: number }
  ).count;
  const authority = grantEvaluatorAuthority;
  const revision = grantEvaluatorAuthorityRevisionSha256;
  if (authority === undefined || revision === undefined) {
    if (row !== null || evidenceCount !== 0) {
      throw new DurableLedgerInvariantError(
        "stored Grant evaluator authority requires exact runtime configuration");
    }
    return;
  }
  requireTypedUID(
    authority.localOwnerPrincipalUid,
    "pri",
    "Grant evaluator local-owner principal_uid");
  if (
    authority.securityProfile.profileRef.trim().length === 0 ||
    authority.securityProfile.displayName.trim().length === 0
  ) {
    throw new DurableLedgerInvariantError(
      "Grant evaluator security profile identity is invalid");
  }
  const capabilities = authority.capabilityRegistry.map((entry) =>
    entry.capability
  );
  if (
    capabilities.some((capability) => capability.trim().length === 0) ||
    new Set(capabilities).size !== capabilities.length ||
    authority.capabilityRegistry.some((entry) =>
      entry.levels.length === 0 ||
      new Set(entry.levels).size !== entry.levels.length ||
      entry.scopeKinds.length === 0 ||
      new Set(entry.scopeKinds).size !== entry.scopeKinds.length ||
      (
        entry.defaultDecision !== GrantDecision.DENY &&
        entry.defaultDecision !== GrantDecision.PROMPT
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Grant evaluator capability registry is invalid");
  }
  const work = authority.capabilityRegistry.find((entry) =>
    entry.capability === "profile.work/1"
  );
  if (
    work === undefined ||
    !work.grantable ||
    !work.levels.includes(GrantLevel.EXECUTE) ||
    !work.scopeKinds.includes("spaceUid") ||
    work.defaultDecision !== GrantDecision.DENY
  ) {
    throw new DurableLedgerInvariantError(
      "Grant evaluator lacks the exact profile.work/1 declaration");
  }
  const profileBytes = canonicalProtoBytes(
    SecurityProfileSchema,
    authority.securityProfile);
  const registryBytes = canonicalGrantCapabilityRegistryBytes(
    authority.capabilityRegistry);
  if (row === null) {
    if (evidenceCount !== 0) {
      throw new DurableLedgerInvariantError(
        "Work eligibility lost its durable Grant evaluator authority");
    }
    database.query(
      `INSERT INTO grant_evaluator_authority(
         singleton, local_owner_principal_uid, security_profile,
         capability_registry, revision_sha256
       ) VALUES (1, ?, ?, ?, ?)`).run(
      authority.localOwnerPrincipalUid,
      profileBytes,
      registryBytes,
      revision);
    return;
  }
  if (
    row.local_owner_principal_uid !== authority.localOwnerPrincipalUid ||
    !bytesEqual(row.security_profile, profileBytes) ||
    !bytesEqual(row.capability_registry, registryBytes) ||
    !bytesEqual(row.revision_sha256, revision)
  ) {
    throw new DurableLedgerInvariantError(
      "Grant evaluator runtime configuration differs from durable authority");
  }
}
