/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import type {
  TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetLimitKind,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  DurableLedgerInvariantError,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  bytesEqual,
  digestLengthFramed,
  encodeSequence,
  requireTypedUID,
  requireUID,
} from "./durable-ledger-support-misc.ts";

export interface ExecutionLeaseAggregateBinding {
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly dispatchUid: string;
  readonly reservationSha256: Uint8Array;
  readonly allocationSha256: Uint8Array;
  readonly bindingSha256: Uint8Array;
}

export interface ExecutionLeasePricingBindingRow {
  readonly harness_ref: string;
  readonly provider_ref: string;
  readonly model_ref: string;
  readonly currency_ref: string;
  readonly valid_from: SQLiteBlob;
  readonly valid_before: SQLiteBlob;
  readonly uncached_prompt_micros_per_million_tokens: SQLiteBlob;
  readonly cached_prompt_micros_per_million_tokens: SQLiteBlob;
  readonly completion_micros_per_million_tokens: SQLiteBlob;
  readonly policy_ref: string;
  readonly policy_revision_sha256: SQLiteBlob;
  readonly pricing_basis: SQLiteBlob;
  readonly pricing_basis_sha256: SQLiteBlob;
  readonly bound_at: SQLiteBlob;
}

export interface ExecutionLeaseDatabaseRow {
  execution_lease_uid: string;
  worker_ref: string;
  nonce: SQLiteBlob;
  host_signature: SQLiteBlob;
  state: number;
  message: SQLiteBlob;
}

export function requireTerminalExecutionLeaseState(
  state: number,
): ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED {
  if (
    state !== ExecutionLeaseState.REVOKED &&
    state !== ExecutionLeaseState.EXPIRED
  ) {
    throw new DurableLedgerInvariantError(
      "stored terminal ExecutionLease state is invalid",
    );
  }
  return state;
}

export function validateAgentTurnLeaseShape(lease: ExecutionLease): void {
  requireUID(lease.executionLeaseUid, "execution_lease_uid");
  requireUID(lease.workerRef, "ExecutionLease.worker_ref");
  requireUID(lease.principalUid, "ExecutionLease.principal_uid");
  requireUID(lease.participantUid, "ExecutionLease.participant_uid");
  requireUID(lease.agentSessionUid ?? "", "ExecutionLease.agent_session_uid");
  requireUID(lease.dispatchUid ?? "", "ExecutionLease.dispatch_uid");
  requireUID(lease.turnUid ?? "", "ExecutionLease.turn_uid");
  const authorizingGrantUids = new Set<string>();
  for (const grantUid of lease.authorizingGrantUids) {
    requireTypedUID(
      grantUid,
      "grt",
      "ExecutionLease authorizing_grant_uids",
    );
    if (authorizingGrantUids.has(grantUid)) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease authorizing Grant uids must be unique",
      );
    }
    authorizingGrantUids.add(grantUid);
  }
  if (
    lease.purpose !== ExecutionLeasePurpose.AGENT_TURN ||
    lease.workItemUid !== undefined ||
    lease.workAttemptUid !== undefined ||
    lease.bridgeUid !== undefined ||
    lease.operationInputSha256 !== undefined ||
    lease.nonce.byteLength !== 32 ||
    lease.hostSignature.byteLength !== 64 ||
    lease.contextManifestSha256.byteLength !== 32 ||
    lease.authoritySha256.byteLength !== 32 ||
    lease.materializedContextSha256?.byteLength !== 32 ||
    lease.contextManifest === undefined ||
    lease.authority === undefined ||
    lease.authority.resources?.maximumContextBytes === undefined ||
    lease.authority.resources.maximumContextBytes <= 0n
  ) {
    throw new DurableLedgerInvariantError("ExecutionLease is not purpose-closed AGENT_TURN authority");
  }
  const manifest = clone(ContextManifestSchema, lease.contextManifest);
  manifest.canonicalSha256 = new Uint8Array();
  const manifestDigest = createHash("sha256")
    .update(canonicalProtoBytes(ContextManifestSchema, manifest))
    .digest();
  const authorityDigest = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, lease.authority))
    .digest();
  if (
    !bytesEqual(lease.contextManifest.canonicalSha256, manifestDigest) ||
    !bytesEqual(lease.contextManifestSha256, manifestDigest) ||
    !bytesEqual(lease.authoritySha256, authorityDigest)
  ) {
    throw new DurableLedgerInvariantError("ExecutionLease canonical authority digest mismatch");
  }
}

export function exceedsLeaseUsageCaps(
  cumulative: TurnUsage,
  lease: ExecutionLease,
): boolean {
  const resources = lease.authority?.resources;
  const maximumTokenCount = resources?.maximumTokenCount;
  const maximumCost = resources?.maximumCost;
  if (
    maximumTokenCount !== undefined &&
    cumulative.promptTokenCount + cumulative.completionTokenCount >=
      maximumTokenCount
  ) {
    return true;
  }
  if (maximumCost !== undefined) {
    if (
      cumulative.cost === undefined ||
      cumulative.cost.currencyRef !== maximumCost.currencyRef
    ) {
      throw new DurableLedgerInvariantError(
        "ReportUsage cannot evaluate the signed cost cap",
      );
    }
    return cumulative.cost.amountMicros >= maximumCost.amountMicros;
  }
  return false;
}

export function exceedsSignedLeaseUsageCaps(
  cumulative: TurnUsage,
  lease: ExecutionLease,
): boolean {
  const resources = lease.authority?.resources;
  const maximumTokenCount = resources?.maximumTokenCount;
  if (
    maximumTokenCount !== undefined &&
    cumulative.promptTokenCount + cumulative.completionTokenCount >
      maximumTokenCount
  ) {
    return true;
  }
  const maximumCost = resources?.maximumCost;
  if (maximumCost === undefined) return false;
  if (
    cumulative.cost === undefined ||
    cumulative.cost.currencyRef !== maximumCost.currencyRef
  ) {
    throw new DurableLedgerInvariantError(
      "ReportUsage cannot evaluate the signed cost cap",
    );
  }
  return cumulative.cost.amountMicros > maximumCost.amountMicros;
}

export function executionLeaseAggregateBindingDigest(input: {
  readonly executionLeaseUid: string;
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly reservationSha256: Uint8Array;
  readonly allocationSha256: Uint8Array;
  readonly authoritySha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.execution-lease-aggregate-binding.v1"),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.limitKind)),
    input.reservationSha256,
    input.allocationSha256,
    input.authoritySha256,
  ]);
}
