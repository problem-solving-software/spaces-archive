/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  fromBinary,
} from "@bufbuild/protobuf";

import type {
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  DurableLedgerInvariantError,
  SQLiteBlob,
} from "./durable-space-ledger.ts";
import {
  requireUID,
  timestampScalar,
} from "./durable-ledger-support-misc.ts";

export interface TransferDatabaseRow {
  transfer_uid: string;
  principal_uid: string;
  message: SQLiteBlob;
  domain_kind: "artifact_upload" | "artifact_download" | "bundle_export" | "bundle_import";
  space_uid: string | null;
  artifact_uid: string | null;
  artifact_version: number | null;
  media_type: string | null;
  turn_uid: string | null;
  dispatch_uid: string | null;
  stage_ref: string | null;
  initiating_session_uid: string | null;
  initiating_origin: "loopback" | "non-loopback" | null;
  plaintext_confirmation_digest: SQLiteBlob | null;
  plaintext_confirmation_request_digest: SQLiteBlob | null;
  idle_timeout_ms: number;
  created_at_ms: number;
  failure_code: string | null;
}

export interface TransferRow {
  transfer: Transfer;
  principalUid: string;
  domainKind: "artifact_upload" | "artifact_download" | "bundle_export" | "bundle_import";
  spaceUid: string | null;
  artifactUid: string | null;
  artifactVersion: number | null;
  mediaType: string | null;
  turnUid: string | null;
  dispatchUid: string | null;
  stageRef: string | null;
  initiatingSessionUid: string | null;
  initiatingOrigin: "loopback" | "non-loopback" | null;
  plaintextConfirmationDigest: Uint8Array | null;
  plaintextConfirmationRequestDigest: Uint8Array | null;
  idleTimeoutMs: number;
  createdAtMs: number;
  failureCode: string | null;
}

export function decodeTransferRow(row: TransferDatabaseRow): TransferRow {
  return {
    transfer: fromBinary(TransferSchema, row.message),
    principalUid: row.principal_uid,
    domainKind: row.domain_kind,
    spaceUid: row.space_uid,
    artifactUid: row.artifact_uid,
    artifactVersion: row.artifact_version,
    mediaType: row.media_type,
    turnUid: row.turn_uid,
    dispatchUid: row.dispatch_uid,
    stageRef: row.stage_ref,
    initiatingSessionUid: row.initiating_session_uid,
    initiatingOrigin: row.initiating_origin,
    plaintextConfirmationDigest: row.plaintext_confirmation_digest === null
      ? null
      : new Uint8Array(row.plaintext_confirmation_digest),
    plaintextConfirmationRequestDigest: row.plaintext_confirmation_request_digest === null
      ? null
      : new Uint8Array(row.plaintext_confirmation_request_digest),
    idleTimeoutMs: row.idle_timeout_ms,
    createdAtMs: row.created_at_ms,
    failureCode: row.failure_code,
  };
}

export function validateTransfer(transfer: Transfer, direction: TransferDirection): void {
  requireUID(transfer.transferUid, "transfer_uid");
  if (
    transfer.direction !== direction ||
    transfer.state === TransferState.UNSPECIFIED ||
    transfer.contentSha256.byteLength !== 32 ||
    transfer.chunkSizeBytes < 1n ||
    transfer.expiresAt === undefined
  ) throw new DurableLedgerInvariantError("Transfer fields are invalid");
  const expectedCount = transfer.sizeBytes === 0n
    ? 0n
    : (transfer.sizeBytes + transfer.chunkSizeBytes - 1n) / transfer.chunkSizeBytes;
  if (transfer.chunkCount !== expectedCount) {
    throw new DurableLedgerInvariantError("Transfer.chunk_count does not match size and chunk size");
  }
  if (
    direction === TransferDirection.UPLOAD &&
    (transfer.state !== TransferState.OPEN || transfer.committedChunkCount !== 0n)
  ) throw new DurableLedgerInvariantError("new upload Transfer must be open at offset zero");
  if (
    direction === TransferDirection.DOWNLOAD &&
    (transfer.state !== TransferState.COMPLETE || transfer.committedChunkCount !== 0n)
  ) throw new DurableLedgerInvariantError("new download Transfer must be complete at offset zero");
  timestampScalar(transfer.expiresAt, "Transfer.expires_at");
}

export function requireStageableTransfer(transfer: Transfer): void {
  if (
    transfer.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
    transfer.chunkSizeBytes > BigInt(Number.MAX_SAFE_INTEGER)
  ) throw new DurableLedgerInvariantError("Bundle Transfer exceeds the protected staging range");
}

export function transferChunkLength(transfer: Transfer, chunkIndex: bigint): number {
  if (chunkIndex >= transfer.chunkCount) return -1;
  const start = chunkIndex * transfer.chunkSizeBytes;
  const remaining = transfer.sizeBytes - start;
  const length = remaining < transfer.chunkSizeBytes ? remaining : transfer.chunkSizeBytes;
  if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DurableLedgerInvariantError("Transfer chunk length exceeds safe host range");
  }
  return Number(length);
}
