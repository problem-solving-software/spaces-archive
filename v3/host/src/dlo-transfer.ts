/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";

import type {
  ArtifactVersion,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  type BundleStagingStore,
} from "./bundle-staging.ts";

import {
  TransferDatabaseRow,
  TransferRow,
  decodeTransferRow,
  normalizeSQLiteError,
  requireMessage,
  requireUID,
  timestamp,
  timestampDate,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  writeTransferRow,
  artifactVersion,
} from "./durable-space-ledger-validators.ts";

import type {
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

import {
  requireBundleStaging,
  requireMatchingIdempotency,
} from "./dlo-misc.ts";

export function ownedTransfer(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  transferUid: string,
  principalUid: string,
  at: Date,
  refresh: boolean): TransferRow {
  requireUID(transferUid, "transfer_uid");
  requireUID(principalUid, "transfer principal_uid");
  const raw = database.query("SELECT * FROM transfers WHERE transfer_uid = ?").get(
    transferUid) as TransferDatabaseRow | null;
  if (raw === null) throw new DurableLedgerInvariantError(`Transfer does not exist: ${transferUid}`);
  if (raw.principal_uid !== principalUid) {
    throw new DurableLedgerInvariantError("Transfer belongs to another principal");
  }
  const row = decodeTransferRow(raw);
  const expires = timestampDate(row.transfer.expiresAt, "Transfer.expires_at");
  if (at.getTime() >= expires.getTime()) {
    if (
      row.transfer.direction === TransferDirection.DOWNLOAD ||
      row.transfer.state === TransferState.COMPLETE
    ) {
      if (row.domainKind.startsWith("bundle_") && row.stageRef !== null) {
        requireBundleStaging(bundleStaging).destroy(row.stageRef);
      }
      throw new DurableLedgerInvariantError("Transfer has expired");
    }
    if (row.transfer.state === TransferState.OPEN) {
      failTransferInsideTransaction(database, row, "expired");
      if (row.domainKind.startsWith("bundle_") && row.stageRef !== null) {
        requireBundleStaging(bundleStaging).destroy(row.stageRef);
      }
    }
  } else if (refresh && row.transfer.state === TransferState.OPEN) {
    refreshTransferInsideTransaction(database, row, at);
  } else if (refresh && row.transfer.direction === TransferDirection.DOWNLOAD) {
    refreshTransferInsideTransaction(database, row, at);
  }
  return row;
}

export function materializeTransferExpiry(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  transferUid: string,
  principalUid: string,
  at: Date): void {
  const transaction = database.transaction(() => {
    ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false);
  });
  try {
    transaction.immediate();
  } catch (error) {
    throw normalizeSQLiteError(error);
  }
}

export function refreshTransferInsideTransaction(
  database: Database,
  row: TransferRow, at: Date): void {
  row.transfer.expiresAt = timestamp(new Date(at.getTime() + row.idleTimeoutMs));
  writeTransferRow(database, row);
}

export function transferCreatedVersion(
  database: Database,
  transferUid: string): ArtifactVersion {
  const result = database.query(
    "SELECT artifact_uid, version FROM transfer_results WHERE transfer_uid = ?").get(transferUid) as { artifact_uid: string; version: number } | null;
  if (result === null) throw new DurableLedgerInvariantError("completed upload has no ArtifactVersion result");
  return artifactVersion(database, result.artifact_uid, result.version);
}

export function transferIdempotency<S extends DescMessage>(
  database: Database,
  idempotency: DurableIdempotencyKey,
  schema: S): Transfer | undefined {
  const existing = idempotencyRow(database, idempotency);
  if (existing === null) return undefined;
  requireMatchingIdempotency(existing, idempotency, schema.typeName);
  const response = fromBinary(schema, existing.result) as MessageShape<S> & {
    transfer?: Transfer;
  };
  return clone(TransferSchema, requireMessage(response.transfer, `${schema.typeName}.transfer`));
}

export function failTransferInsideTransaction(
  database: Database,
  row: TransferRow, reason: string): void {
  row.transfer.state = TransferState.FAILED;
  row.failureCode = reason;
  writeTransferRow(database, row);
}

export function insertTransfer(
  database: Database,
  clock: () => Date,
  transfer: Transfer,
  principalUid: string,
  domain:
    | {
      kind: "artifact_upload";
      artifactUid: string;
      mediaType: string;
      turnUid?: string;
      dispatchUid?: string;
    }
    | { kind: "artifact_download"; artifactUid: string; artifactVersion: number }
    | { kind: "bundle_export"; spaceUid: string; stageRef: string }
    | {
      kind: "bundle_import";
      stageRef: string;
      initiatingSessionUid: string;
      initiatingOrigin: "loopback" | "non-loopback";
      plaintextConfirmationDigest?: Uint8Array;
      plaintextConfirmationRequestDigest?: Uint8Array;
    }): void {
  if (database.query("SELECT 1 FROM transfers WHERE transfer_uid = ?").get(transfer.transferUid)) {
    throw new DurableLedgerInvariantError(`transfer_uid already exists: ${transfer.transferUid}`);
  }
  const expires = timestampDate(transfer.expiresAt, "Transfer.expires_at");
  const timeout = expires.getTime() - clock().getTime();
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    throw new DurableLedgerInvariantError("Transfer idle timeout must be positive");
  }
  database.query(
    `INSERT INTO transfers(
       transfer_uid, principal_uid, message, domain_kind, space_uid, artifact_uid,
       artifact_version, media_type, turn_uid, dispatch_uid, stage_ref,
       initiating_session_uid, initiating_origin, plaintext_confirmation_digest,
       plaintext_confirmation_request_digest,
       idle_timeout_ms, created_at_ms, failure_code
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
    transfer.transferUid,
    principalUid,
    toBinary(TransferSchema, transfer),
    domain.kind,
    "spaceUid" in domain ? domain.spaceUid : null,
    "artifactUid" in domain ? domain.artifactUid : null,
    "artifactVersion" in domain ? domain.artifactVersion : null,
    "mediaType" in domain ? domain.mediaType : null,
    "turnUid" in domain ? domain.turnUid ?? null : null,
    "dispatchUid" in domain ? domain.dispatchUid ?? null : null,
    "stageRef" in domain ? domain.stageRef : null,
    "initiatingSessionUid" in domain ? domain.initiatingSessionUid : null,
    "initiatingOrigin" in domain ? domain.initiatingOrigin : null,
    "plaintextConfirmationDigest" in domain
      ? domain.plaintextConfirmationDigest ?? null
      : null,
    "plaintextConfirmationRequestDigest" in domain
      ? domain.plaintextConfirmationRequestDigest ?? null
      : null,
    timeout,
    clock().getTime());
}
