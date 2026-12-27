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
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  Ask,
  AutonomyApproval,
  AutonomyApprovalVariant,
  Turn,
  TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskExpiryBehavior,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  GrantLevel,
  TurnSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantKind,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  Artifact,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  estimateHostUsageCostMicros,
  HostUsagePricingCatalog,
  isCanonicalIso4217Currency,
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import {
  autonomyGrantScopeKey,
  bytesEqual,
  canonicalBudgetPreconsumeGenerationTeardownRequest,
  decodeStoredCanonical,
  encodeSequence,
  errorMessage,
  sha256,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  requireParticipant,
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  boardLastSequenceInsideTransaction,
  storeParticipant,
  requireEntitySpace,
  updateEntity,
  readJoinedMessages,
  readExecutionLeasePricingBinding,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";
import {
  BudgetPreconsumeGenerationTeardownRequest,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  requireMatchingIdempotency,
} from "./dlo-misc-group2.ts";

export function resolveInitialUsagePricingBasis(
  usagePricingCatalog: HostUsagePricingCatalog | undefined,
  lease: ExecutionLease,
  session: AgentSession): HostUsagePricingBasis | undefined {
  const maximumCost = lease.authority?.resources?.maximumCost;
  if (
    maximumCost !== undefined &&
    (
      !isCanonicalIso4217Currency(maximumCost.currencyRef) ||
      maximumCost.amountMicros <= 0n
    )
  ) {
    throw new DurableLedgerInvariantError(
      "signed maximum_cost is not a canonical positive monetary amount");
  }
  if (lease.issuedAt === undefined || lease.expiresAt === undefined) {
    throw new DurableLedgerInvariantError(
      "pricing requires the signed lease interval");
  }
  if (usagePricingCatalog === undefined) {
    if (maximumCost !== undefined) {
      throw new DurableLedgerInvariantError(
        "cost-capped lease has no trusted Host pricing catalog");
    }
    return undefined;
  }
  try {
    const basis = usagePricingCatalog.resolve({
      harnessRef: session.harnessRef,
      providerRef: session.providerRef,
      modelRef: session.modelRef,
      issuedAt: lease.issuedAt,
      expiresAt: lease.expiresAt,
      ...(maximumCost === undefined
        ? {}
        : { currencyRef: maximumCost.currencyRef }),
    });
    if (basis === undefined && maximumCost !== undefined) {
      throw new DurableLedgerInvariantError(
        "cost-capped lease has no deterministic price in its currency");
    }
    return basis;
  } catch (error) {
    if (error instanceof DurableLedgerInvariantError) throw error;
    throw new DurableLedgerInvariantError(
      `trusted Host pricing lookup failed: ${errorMessage(error)}`);
  }
}

export function insertPreconsumeGenerationTeardownRequestInsideTransaction(
  database: Database,
  identity: {
    readonly predecessor: ExecutionLease;
    readonly workerGeneration: bigint;
    readonly allocatedAt: MessageShape<typeof TimestampSchema>;
    readonly predecessorLeaseSha256: Uint8Array;
    readonly invalidationSetSha256: Uint8Array;
  },
  idempotencyKey: string,
  requestedAt: MessageShape<typeof TimestampSchema>): BudgetPreconsumeGenerationTeardownRequest {
  const predecessorExecutionLeaseUid =
    identity.predecessor.executionLeaseUid;
  const request = {
    predecessorExecutionLeaseUid,
    turnUid: identity.predecessor.turnUid!,
    agentSessionUid: identity.predecessor.agentSessionUid!,
    workerGeneration: identity.workerGeneration,
    predecessorLeaseSha256: identity.predecessorLeaseSha256,
    invalidationSetSha256: identity.invalidationSetSha256,
    idempotencyKey,
    requestedAt,
  };
  const requestBytes =
    canonicalBudgetPreconsumeGenerationTeardownRequest(request);
  const requestSha256 = createHash("sha256")
    .update(requestBytes)
    .digest();
  database.query(
    `INSERT INTO budget_preconsume_generation_teardown_requests(
       predecessor_execution_lease_uid, turn_uid, agent_session_uid,
       worker_generation, predecessor_lease_sha256,
       invalidation_set_sha256, idempotency_key, request_sha256,
       request, requested_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    predecessorExecutionLeaseUid,
    request.turnUid,
    request.agentSessionUid,
    encodeSequence(request.workerGeneration),
    request.predecessorLeaseSha256,
    request.invalidationSetSha256,
    request.idempotencyKey,
    requestSha256,
    requestBytes,
    canonicalProtoBytes(TimestampSchema, requestedAt));
  return {
    ...request,
    predecessorLeaseSha256:
      Uint8Array.from(request.predecessorLeaseSha256),
    invalidationSetSha256:
      Uint8Array.from(request.invalidationSetSha256),
    requestedAt: clone(TimestampSchema, requestedAt),
    requestSha256: Uint8Array.from(requestSha256),
  };
}

export function reconcileRequiredParticipantsInsideTransaction(
  database: Database,
  requiredParticipants: readonly Participant[]): void {
  if (requiredParticipants.length === 0) return;
  // Host identities exist before any Space; admission below only adds room membership.
  for (const participant of requiredParticipants) storeParticipant(database, participant);
  // Space messages are protobuf bytes, so archived status is checked after decoding rather than
  // through a SQL projection.
  for (const row of database.query(
    "SELECT message FROM spaces ORDER BY space_uid").all() as Array<{ message: SQLiteBlob }>) {
    const space = fromBinary(SpaceSchema, row.message);
    if (space.status === SpaceStatus.ACTIVE) {
      admitRequiredParticipantsInsideTransaction(database, requiredParticipants, space.spaceUid);
    }
  }
}

export function readMessages<Desc extends DescMessage>(
  database: Database,
  table: string,
  scopeColumn: string,
  scope: string,
  orderColumn: string,
  schema: Desc): MessageShape<Desc>[] {
  return readJoinedMessages(database, 
    `SELECT message FROM ${table} WHERE ${scopeColumn} = ? ORDER BY ${orderColumn}`,
    scope,
    schema);
}

export function validateInitialAutonomyApprovalInsideTransaction(
  database: Database,
  ask: Ask,
  approval: AutonomyApproval,
  selectedVariant: AutonomyApprovalVariant,
  at: Date): void {
  if (
    approval.delegatePrincipalUid.length === 0 ||
    approval.delegateParticipantUid.length === 0 ||
    approval.spaceUid !== ask.spaceUid ||
    approval.threadUid !== ask.threadUid ||
    approval.missionDigestSha256.byteLength !== 32 ||
    approval.missionSummary.trim().length === 0 ||
    approval.challengeNonce.byteLength < 16 ||
    ask.expiryBehavior !== AskExpiryBehavior.FAIL ||
    ask.defaultOptionKey !== undefined
  ) {
    throw new DurableLedgerInvariantError(
      "initial autonomy approval binding is invalid");
  }
  const delegate = requireParticipant(database, 
    ask.spaceUid,
    approval.delegateParticipantUid);
  if (
    delegate.kind === ParticipantKind.HUMAN ||
    delegate.deactivatedAt !== undefined ||
    delegate.principalUid !== approval.delegatePrincipalUid
  ) {
    throw new DurableLedgerInvariantError(
      "autonomy delegate is not an active dedicated hosted participant");
  }
  requireEntitySpace(database, 
    "threads",
    "thread_uid",
    ask.threadUid,
    ask.spaceUid);
  for (const variant of approval.variants) {
    const envelope = variant.envelope;
    if (
      (variant.mode !== AutonomyMode.BALANCED &&
        variant.mode !== AutonomyMode.FULL) ||
      envelope === undefined ||
      variant.expiresAt === undefined ||
      timestampScalar(variant.expiresAt, "autonomy variant expires_at") <=
        BigInt(at.getTime()) * 1_000_000n ||
      variant.envelopeDigestSha256.byteLength !== 32 ||
      !bytesEqual(
        variant.envelopeDigestSha256,
        sha256(canonicalProtoBytes(AutonomyEnvelopeSchema, envelope))) ||
      envelope.capabilityAllowances.length === 0 ||
      (envelope.budgetUid === undefined) !==
        (variant.approvedBudgetBinding === undefined) ||
      (
        envelope.budgetUid !== undefined &&
        variant.approvedBudgetBinding?.budgetUid !== envelope.budgetUid
      )
    ) {
      throw new DurableLedgerInvariantError(
        "autonomy approval variant is invalid");
    }
    const requirements = new Set<string>();
    for (const allowance of envelope.capabilityAllowances) {
      if (
        allowance.capability.trim().length === 0 ||
        allowance.maximumLevel === GrantLevel.UNSPECIFIED ||
        allowance.scopes.length === 0
      ) {
        throw new DurableLedgerInvariantError(
          "autonomy capability allowance is invalid");
      }
      for (const scope of allowance.scopes) {
        const key = `${allowance.capability}\0${allowance.maximumLevel}\0${
          autonomyGrantScopeKey(scope)
        }`;
        if (requirements.has(key)) {
          throw new DurableLedgerInvariantError(
            "autonomy capability requirement is duplicated");
        }
        requirements.add(key);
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
        throw new DurableLedgerInvariantError(
          "autonomy envelope registry references are invalid");
      }
    }
    if (
      envelope.authorizedEffects.some((effect) =>
        effect.effectRef.trim().length === 0 ||
        effect.targetRef.trim().length === 0
      )
    ) {
      throw new DurableLedgerInvariantError(
        "autonomy envelope effect is invalid");
    }
  }
  if (
    !approval.variants.some((candidate) =>
      equals(AutonomyApprovalVariantSchema, candidate, selectedVariant)
    )
  ) {
    throw new DurableLedgerInvariantError(
      "selected autonomy variant is not the persisted variant");
  }
}

export function artifactIdempotency<S extends DescMessage>(
  database: Database,
  idempotency: DurableIdempotencyKey,
  schema: S,
  select: (response: MessageShape<S>) => Artifact): Artifact | undefined {
  const existing = idempotencyRow(database, idempotency);
  if (existing === null) return undefined;
  requireMatchingIdempotency(existing, idempotency, schema.typeName);
  return clone(ArtifactSchema, select(fromBinary(schema, existing.result)));
}

export function admitRequiredParticipantsInsideTransaction(
  database: Database,
  requiredParticipants: readonly Participant[],
  spaceUid: string): void {
  const spaceRow = database.query(
    "SELECT message FROM spaces WHERE space_uid = ?").get(spaceUid) as { message: SQLiteBlob } | null;
  if (spaceRow === null || fromBinary(SpaceSchema, spaceRow.message).status !== SpaceStatus.ACTIVE) {
    return;
  }
  for (const participant of requiredParticipants) {
    storeParticipant(database, participant);
    database.query(
      `INSERT INTO space_participants(space_uid, participant_uid)
       VALUES (?, ?) ON CONFLICT(space_uid, participant_uid) DO NOTHING`).run(spaceUid, participant.participantUid);
  }
}

export function writeTurn(
  database: Database,
  turn: Turn): void {
  updateEntity(database, "turns", "turn_uid", turn.turnUid, TurnSchema, turn);
}

export function priceLeaseUsage(
  database: Database,
  lease: ExecutionLease,
  session: AgentSession,
  usage: TurnUsage,
  includeZeroForCap = false): TurnUsage {
  const basis = readExecutionLeasePricingBinding(database, lease, session);
  if (basis === undefined) return clone(TurnUsageSchema, usage);
  const hasTokens = usage.promptTokenCount !== 0n ||
    usage.completionTokenCount !== 0n ||
    (usage.cachedPromptTokenCount ?? 0n) !== 0n;
  if (!hasTokens && !includeZeroForCap) {
    return clone(TurnUsageSchema, usage);
  }
  let amountMicros: bigint;
  try {
    amountMicros = estimateHostUsageCostMicros(basis, usage);
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `Host-estimated usage cost failed: ${errorMessage(error)}`);
  }
  return create(TurnUsageSchema, {
    promptTokenCount: usage.promptTokenCount,
    completionTokenCount: usage.completionTokenCount,
    ...(usage.cachedPromptTokenCount === undefined
      ? {}
      : { cachedPromptTokenCount: usage.cachedPromptTokenCount }),
    cost: { currencyRef: basis.currencyRef, amountMicros },
  });
}

export function replayBoardPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint): readonly EventEnvelope[] {
  if (fromSequence < 1n || fromSequence > MAX_UINT64) {
    throw new DurableLedgerInvariantError(
      "board resume sequence is outside uint64 event range");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new DurableLedgerInvariantError(
      "board replay page limit must be a positive integer");
  }
  const lastSequence = boardLastSequenceInsideTransaction(database, spaceUid);
  const through = throughSequence ?? lastSequence;
  if (through < fromSequence || through > lastSequence) return [];
  const rows = database.query(
    `SELECT envelope FROM board_events
     WHERE space_uid = ? AND seq >= ? AND seq <= ?
     ORDER BY seq LIMIT ?`).all(
    spaceUid,
    encodeSequence(fromSequence),
    encodeSequence(through),
    limit) as Array<{ envelope: SQLiteBlob }>;
  return rows.map(({ envelope }) =>
    decodeStoredCanonical(
      EventEnvelopeSchema,
      envelope,
      "stored Board EventEnvelope is invalid")
  );
}
