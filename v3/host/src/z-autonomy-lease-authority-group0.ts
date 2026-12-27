import {
  createHash,
} from "node:crypto";
import {
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  AutonomySession,
  Grant,
  GrantScope,
  Turn,
  Dispatch,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AutonomyMode,
  AutonomyState,
  AutonomyEnvelopeSchema,
  AutonomySessionSchema,
  GrantLevel,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  autonomyGrantSetSha256,
  validateBudgetBinding,
  validateGrant,
  validateGrantCoverage,
} from "./z-autonomy-lease-authority-group1.ts";

export interface AutonomyLeaseAuthorityResolution {
  /** The canonical session snapshot from the trusted live authority store. */
  readonly session: AutonomySession;
  /** Exact canonical live ALLOW Grants used for this lease, in lease order. */
  readonly authorizingGrants: readonly Grant[];
  /** Sole Ask whose atomic approval created this session. */
  readonly approvalAskUid: string;
  /**
   * Digest of the resolver's complete live evaluation revision (registry, security profile,
   * principal state, Grants, session state, dispatch-count reservation, and Budget view).
   */
  readonly evaluationRevisionSha256: Uint8Array;
}

export interface AutonomyLeaseAuthorityResolutionInput {
  readonly lease: ExecutionLease;
  readonly agentSession: AgentSession;
  readonly turn: Turn;
  readonly dispatch: Dispatch;
  readonly trustedNow: Date;
}

export interface AutonomyLeaseAuthorityResolver {
  resolve(
    input: AutonomyLeaseAuthorityResolutionInput,
  ): AutonomyLeaseAuthorityResolution | undefined;
}

export interface VerifiedAutonomyLeaseAuthority {
  readonly autonomySessionUid: string;
  readonly approvalAskUid: string;
  readonly checkedAtBytes: Uint8Array;
  readonly evaluationRevisionSha256: Uint8Array;
  readonly sessionBytes: Uint8Array;
  readonly sessionSha256: Uint8Array;
  readonly envelopeSha256: Uint8Array;
  readonly grantSetSha256: Uint8Array;
  readonly grants: readonly {
    readonly grantUid: string;
    readonly messageBytes: Uint8Array;
    readonly messageSha256: Uint8Array;
  }[];
  readonly bindingSha256: Uint8Array;
}

export class AutonomyLeaseAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutonomyLeaseAuthorityError";
  }
}

export function hasAutonomyLeaseAuthority(lease: ExecutionLease): boolean {
  return lease.autonomySessionUid !== undefined;
}

export function validateAutonomyLeaseAuthority(
  resolver: AutonomyLeaseAuthorityResolver | undefined,
  input: AutonomyLeaseAuthorityResolutionInput,
  enforceStartIdleDeadline = true,
): VerifiedAutonomyLeaseAuthority | undefined {
  const { lease } = input;
  const tuplePresence = [
    lease.autonomySessionUid !== undefined,
    lease.autonomyEnvelopeSha256 !== undefined,
    lease.missionDigestSha256 !== undefined,
  ];
  if (tuplePresence.some(Boolean) && !tuplePresence.every(Boolean)) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease autonomy authority tuple is incomplete",
    );
  }
  if (!tuplePresence[0]) {
    if (input.dispatch.autonomySessionUid !== undefined) {
      throw new AutonomyLeaseAuthorityError(
        "autonomy-tagged Dispatch requires an autonomy-tagged ExecutionLease",
      );
    }
    return undefined;
  }
  if (resolver === undefined) {
    throw new AutonomyLeaseAuthorityError(
      "autonomy-tagged ExecutionLease has no trusted authority resolver",
    );
  }
  const resolved = resolver.resolve(input);
  if (resolved === undefined) {
    throw new AutonomyLeaseAuthorityError(
      "autonomy-tagged ExecutionLease is not currently authorized",
    );
  }
  return verifyResolution(input, resolved, enforceStartIdleDeadline);
}

export function verifyResolution(
  input: AutonomyLeaseAuthorityResolutionInput,
  resolved: AutonomyLeaseAuthorityResolution,
  enforceStartIdleDeadline: boolean,
): VerifiedAutonomyLeaseAuthority {
  const { lease, agentSession, turn, dispatch, trustedNow } = input;
  const session = resolved.session;
  const nowNanos = dateNanos(trustedNow);
  const expiresNanos = timestampNanos(session.expiresAt, "AutonomySession.expires_at");
  const leaseExpiresNanos = timestampNanos(
    lease.expiresAt,
    "ExecutionLease.expires_at",
  );
  const lastActivityNanos = timestampNanos(
    session.lastActivityAt,
    "AutonomySession.last_activity_at",
  );
  const envelope = session.envelope;

  requireUid(session.autonomySessionUid, "AutonomySession.autonomy_session_uid");
  requireUid(
    session.authorizingPrincipalUid,
    "AutonomySession.authorizing_principal_uid",
  );
  requireUid(
    session.delegatePrincipalUid,
    "AutonomySession.delegate_principal_uid",
  );
  requireUid(
    session.delegateParticipantUid,
    "AutonomySession.delegate_participant_uid",
  );
  requireUid(session.spaceUid, "AutonomySession.space_uid");
  requireUid(resolved.approvalAskUid, "autonomy approval ask_uid");
  requireDigest(
    resolved.evaluationRevisionSha256,
    "autonomy evaluation revision",
  );
  if (
    session.state !== AutonomyState.ACTIVE ||
    (session.mode !== AutonomyMode.BALANCED &&
      session.mode !== AutonomyMode.FULL) ||
    timestampNanos(session.createdAt, "AutonomySession.created_at") > nowNanos ||
    lastActivityNanos <
      timestampNanos(session.createdAt, "AutonomySession.created_at") ||
    lastActivityNanos > nowNanos ||
    nowNanos >= expiresNanos ||
    leaseExpiresNanos > expiresNanos
  ) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomySession is not active for the complete lease lifetime",
    );
  }
  if (
    envelope === undefined ||
    session.delegatePrincipalUid !== lease.principalUid ||
    session.delegateParticipantUid !== lease.participantUid ||
    agentSession.participantUid !== session.delegateParticipantUid ||
    turn.participantUid !== session.delegateParticipantUid ||
    session.spaceUid !== agentSession.spaceUid ||
    session.spaceUid !== turn.spaceUid ||
    session.spaceUid !== dispatch.spaceUid ||
    (session.threadUid !== undefined &&
      (session.threadUid !== agentSession.threadUid ||
        session.threadUid !== turn.threadUid ||
        session.threadUid !== dispatch.threadUid))
  ) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomySession delegate or conversation topology differs",
    );
  }
  validateEnvelopeStructure(session);
  if (
    dispatch.autonomySessionUid !== session.autonomySessionUid ||
    lease.autonomySessionUid !== session.autonomySessionUid
  ) {
    throw new AutonomyLeaseAuthorityError(
      "Dispatch, session, and lease autonomy identities differ",
    );
  }
  requireDigest(session.missionDigestSha256, "AutonomySession mission digest");
  if (
    !sameBytes(lease.missionDigestSha256!, session.missionDigestSha256) ||
    session.missionSummary.trim().length === 0
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease mission does not match its AutonomySession",
    );
  }
  const envelopeBytes = canonicalProtoBytes(AutonomyEnvelopeSchema, envelope);
  const envelopeSha256 = sha256(envelopeBytes);
  if (!sameBytes(lease.autonomyEnvelopeSha256!, envelopeSha256)) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease envelope digest is not canonical",
    );
  }
  if (
    lease.approvalAskUid !== resolved.approvalAskUid ||
    lease.approvalClientUid !== session.answeringClientUid ||
    !sameOptionalBytes(
      lease.approvalAssertionSha256,
      session.authorizationAssertionSha256,
    ) ||
    session.authorizationMethodRef.trim().length === 0
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease approval lineage differs from trusted session creation",
    );
  }
  if (envelope.maximumDispatchCount !== undefined) {
    throw new AutonomyLeaseAuthorityError(
      "maximum_dispatch_count requires a durable reservation profile",
    );
  }
  if (envelope.idleTimeoutMs !== undefined) {
    if (envelope.idleTimeoutMs === 0n) {
      throw new AutonomyLeaseAuthorityError(
        "AutonomySession idle timeout must be positive",
      );
    }
    const idleDeadline = lastActivityNanos +
      envelope.idleTimeoutMs * 1_000_000n;
    if (
      enforceStartIdleDeadline &&
      (nowNanos >= idleDeadline || leaseExpiresNanos > idleDeadline)
    ) {
      throw new AutonomyLeaseAuthorityError(
        "ExecutionLease outlives its AutonomySession idle deadline",
      );
    }
  }
  if (
    (envelope.executionProfile === undefined &&
      lease.executionProfile !== 0) ||
    (envelope.executionProfile !== undefined &&
      lease.executionProfile !== envelope.executionProfile)
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease execution profile differs from its approved envelope",
    );
  }
  validateEnvelopeContainment(lease, session);
  validateBudgetBinding(session);

  const grantUids = resolved.authorizingGrants.map((grant) => grant.grantUid);
  if (
    grantUids.length === 0 ||
    new Set(grantUids).size !== grantUids.length ||
    !sameStrings(grantUids, lease.authorizingGrantUids)
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease authorizing Grant set is not exact",
    );
  }
  const approvedGrantUids = new Set(session.grantUids);
  if (
    approvedGrantUids.size !== session.grantUids.length ||
    session.grantUids.some((uid) => uid.length === 0)
  ) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomySession approved Grant set is invalid",
    );
  }
  const grants = resolved.authorizingGrants.map((grant) => {
    validateGrant(grant, session, leaseExpiresNanos, expiresNanos, nowNanos);
    if (!approvedGrantUids.has(grant.grantUid)) {
      throw new AutonomyLeaseAuthorityError(
        "ExecutionLease Grant is outside its approved AutonomySession",
      );
    }
    const messageBytes = canonicalProtoBytes(GrantSchema, grant);
    return {
      grantUid: grant.grantUid,
      messageBytes,
      messageSha256: sha256(messageBytes),
    };
  });
  validateGrantCoverage(lease, grants.map((_, index) =>
    resolved.authorizingGrants[index]!
  ));

  const sessionBytes = canonicalProtoBytes(AutonomySessionSchema, session);
  const sessionSha256 = sha256(sessionBytes);
  const grantSetSha256 = autonomyGrantSetSha256(grants);
  const checkedAt = toBinary(
    TimestampSchema,
    {
      $typeName: "google.protobuf.Timestamp",
      seconds: BigInt(Math.floor(trustedNow.getTime() / 1_000)),
      nanos: (trustedNow.getTime() % 1_000) * 1_000_000,
    } satisfies MessageShape<typeof TimestampSchema>,
  );
  const bindingSha256 = autonomyLeaseBindingSha256({
    executionLeaseUid: lease.executionLeaseUid,
    autonomySessionUid: session.autonomySessionUid,
    approvalAskUid: resolved.approvalAskUid,
    checkedAtBytes: checkedAt,
    evaluationRevisionSha256: resolved.evaluationRevisionSha256,
    sessionSha256,
    envelopeSha256,
    grantSetSha256,
  });
  return {
    autonomySessionUid: session.autonomySessionUid,
    approvalAskUid: resolved.approvalAskUid,
    checkedAtBytes: checkedAt,
    evaluationRevisionSha256:
      new Uint8Array(resolved.evaluationRevisionSha256),
    sessionBytes,
    sessionSha256,
    envelopeSha256,
    grantSetSha256,
    grants,
    bindingSha256,
  };
}

export function autonomyLeaseBindingSha256(input: {
  readonly executionLeaseUid: string;
  readonly autonomySessionUid: string;
  readonly approvalAskUid: string;
  readonly checkedAtBytes: Uint8Array;
  readonly evaluationRevisionSha256: Uint8Array;
  readonly sessionSha256: Uint8Array;
  readonly envelopeSha256: Uint8Array;
  readonly grantSetSha256: Uint8Array;
}): Uint8Array {
  return digestParts("spaces.autonomy-lease-binding.v1", [
    new TextEncoder().encode(input.executionLeaseUid),
    new TextEncoder().encode(input.autonomySessionUid),
    new TextEncoder().encode(input.approvalAskUid),
    input.checkedAtBytes,
    input.evaluationRevisionSha256,
    input.sessionSha256,
    input.envelopeSha256,
    input.grantSetSha256,
  ]);
}

export function validateEnvelopeContainment(
  lease: ExecutionLease,
  session: AutonomySession,
): void {
  const envelope = session.envelope!;
  for (const allowance of lease.authority!.capabilityAllowances) {
    const approved = envelope.capabilityAllowances.find((candidate) =>
      candidate.capability === allowance.capability &&
      candidate.maximumLevel >= allowance.maximumLevel
    );
    if (
      allowance.capability.length === 0 ||
      allowance.maximumLevel === GrantLevel.UNSPECIFIED ||
      allowance.scopes.length === 0 ||
      approved === undefined ||
      allowance.scopes.some((scope) =>
        !approved.scopes.some((ceiling) => scopeContains(ceiling, scope))
      )
    ) {
      throw new AutonomyLeaseAuthorityError(
        "ExecutionLease capability authority exceeds its approved envelope",
      );
    }
  }
  const approvedPaths = envelope.capabilityAllowances.flatMap((allowance) =>
    allowance.scopes.filter((scope) => scope.scope.case === "pathPrefix")
  );
  if (
    lease.authority!.workspacePathPrefixes.some((path) =>
      !approvedPaths.some((scope) =>
        pathContains(scope.scope.value as string, path)
      )
    ) ||
    lease.authority!.mcpServerRefs.some((ref) =>
      !envelope.serviceRefs.includes(ref)
    ) ||
    lease.authority!.networkPolicy!.destinationRefs.some((ref) =>
      !envelope.networkDomainRefs.includes(ref)
    ) ||
    lease.authority!.effectRefs.some((ref) =>
      !envelope.authorizedEffects.some((effect) => effect.effectRef === ref)
    )
  ) {
    throw new AutonomyLeaseAuthorityError(
      "ExecutionLease path, service, network, or effect authority exceeds its envelope",
    );
  }
}

export function validateEnvelopeStructure(session: AutonomySession): void {
  const envelope = session.envelope!;
  const allowanceKeys = new Set<string>();
  for (const allowance of envelope.capabilityAllowances) {
    if (
      allowance.capability.trim().length === 0 ||
      allowance.maximumLevel === GrantLevel.UNSPECIFIED ||
      allowance.scopes.length === 0
    ) {
      throw new AutonomyLeaseAuthorityError(
        "AutonomyEnvelope capability allowance is invalid",
      );
    }
    for (const scope of allowance.scopes) {
      const key = `${allowance.capability}\0${allowance.maximumLevel}\0${
        scopeKey(scope)
      }`;
      if (allowanceKeys.has(key)) {
        throw new AutonomyLeaseAuthorityError(
          "AutonomyEnvelope capability allowance is duplicated",
        );
      }
      allowanceKeys.add(key);
    }
  }
  for (const refs of [
    envelope.recipientRefs,
    envelope.serviceRefs,
    envelope.networkDomainRefs,
  ]) {
    if (
      refs.some((ref) => ref.trim().length === 0) ||
      new Set(refs).size !== refs.length
    ) {
      throw new AutonomyLeaseAuthorityError(
        "AutonomyEnvelope registry references are invalid",
      );
    }
  }
  const effects = envelope.authorizedEffects.map((effect) =>
    `${effect.effectRef}\0${effect.targetRef}`
  );
  if (
    envelope.authorizedEffects.some((effect) =>
      effect.effectRef.trim().length === 0 ||
      effect.targetRef.trim().length === 0
    ) ||
    new Set(effects).size !== effects.length
  ) {
    throw new AutonomyLeaseAuthorityError(
      "AutonomyEnvelope effects are invalid",
    );
  }
}

export function scopeContains(ceiling: GrantScope, requested: GrantScope): boolean {
  if (ceiling.scope.case === "hostWide") {
    return ceiling.scope.value === true;
  }
  if (ceiling.scope.case !== requested.scope.case) return false;
  if (ceiling.scope.case === "pathPrefix") {
    return pathContains(ceiling.scope.value, requested.scope.value as string);
  }
  return ceiling.scope.value === requested.scope.value;
}

export function scopeKey(scope: GrantScope): string {
  switch (scope.scope.case) {
    case "hostWide":
      if (scope.scope.value !== true) {
        throw new AutonomyLeaseAuthorityError(
          "AutonomyEnvelope host-wide scope is invalid",
        );
      }
      return "host";
    case "spaceUid":
      requireUid(scope.scope.value, "AutonomyEnvelope scope space_uid");
      return `space:${scope.scope.value}`;
    case "terminalUid":
      requireUid(scope.scope.value, "AutonomyEnvelope scope terminal_uid");
      return `terminal:${scope.scope.value}`;
    case "pathPrefix":
      return `path:${normalizePath(scope.scope.value)}`;
    default:
      throw new AutonomyLeaseAuthorityError(
        "AutonomyEnvelope scope is unspecified",
      );
  }
}

export function pathContains(prefix: string, candidate: string): boolean {
  const normalizedPrefix = normalizePath(prefix);
  const normalizedCandidate = normalizePath(candidate);
  return normalizedCandidate === normalizedPrefix ||
    normalizedCandidate.startsWith(`${normalizedPrefix}/`);
}

export function normalizePath(value: string): string {
  if (!value.startsWith("/") || value.includes("\0")) {
    throw new AutonomyLeaseAuthorityError("autonomy path is not absolute");
  }
  const parts: string[] = [];
  for (const part of value.normalize("NFC").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
}

export function timestampNanos(
  value: MessageShape<typeof TimestampSchema> | undefined,
  label: string,
): bigint {
  if (
    value === undefined ||
    value.nanos < 0 ||
    value.nanos >= 1_000_000_000
  ) {
    throw new AutonomyLeaseAuthorityError(`${label} is invalid`);
  }
  return value.seconds * 1_000_000_000n + BigInt(value.nanos);
}

export function dateNanos(value: Date): bigint {
  if (!Number.isFinite(value.getTime())) {
    throw new AutonomyLeaseAuthorityError("trusted time is invalid");
  }
  return BigInt(value.getTime()) * 1_000_000n;
}

export function requireUid(value: string, label: string): void {
  if (value.length === 0 || value.includes("\0")) {
    throw new AutonomyLeaseAuthorityError(`${label} is invalid`);
  }
}

export function requireDigest(value: Uint8Array, label: string): void {
  if (value.byteLength !== 32) {
    throw new AutonomyLeaseAuthorityError(`${label} must be 32 bytes`);
  }
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export function digestParts(domain: string, parts: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256").update(`${domain}\0`);
  for (const part of parts) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(part.byteLength));
    hash.update(length).update(part);
  }
  return hash.digest();
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}

export function sameOptionalBytes(
  left: Uint8Array | undefined,
  right: Uint8Array | undefined,
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined && sameBytes(left, right);
}

export function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}
