import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";

import {
  createHash,
} from "node:crypto";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  TransferChunkSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  AbortTransferResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BundleStagingError,
  type BundleStagingStore,
} from "./bundle-staging.ts";
import {
  bytesEqual,
  encodeSequence,
  normalizeSQLiteError,
  requireText,
  timestamp,
  transferChunkLength,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import {
  downloadTransferBytes,
} from "./durable-space-ledger-validators.ts";
import {
  ownedTransfer,
  materializeTransferExpiry,
  refreshTransferInsideTransaction,
  transferIdempotency,
  failTransferInsideTransaction,
  requireBundleStaging,
} from "./durable-ledger-ops.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";
import {
  DurableTransferDomainKind,
  IdempotentTransferResult,
} from "./durable-space-ledger.ts";

export function ledgerGetTransfer(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  transferUid: string,
  principalUid: string,
  at: Date = clock(),
): Transfer {
    const transaction = database.transaction(() =>
      ownedTransfer(database, bundleStaging, transferUid, principalUid, at, true).transfer
    );
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerTransferDomain(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  transferUid: string,
  principalUid: string,
  at: Date = clock(),
): DurableTransferDomainKind {
    const transaction = database.transaction(() =>
      ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false).domainKind
    );
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFailBundleImportTransfer(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  transferUid: string,
  principalUid: string,
  reason: string,
  at: Date = clock(),
): Transfer {
    let stageRef: string | null = null;
    const transaction = database.transaction(() => {
      const row = ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false);
      if (row.domainKind !== "bundle_import") {
        throw new DurableLedgerInvariantError("Transfer is not a Bundle import upload");
      }
      stageRef = row.stageRef;
      if (row.transfer.state === TransferState.OPEN) {
        failTransferInsideTransaction(database, row, reason);
      }
      return clone(TransferSchema, row.transfer);
    });
    try {
      const transfer = transaction.immediate();
      if (stageRef !== null) requireBundleStaging(bundleStaging).destroy(stageRef);
      return transfer;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerSendTransferChunk(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  transferUid: string,
  principalUid: string,
  chunkIndex: bigint,
  data: Uint8Array,
  at: Date = clock(),
): Transfer {
    if (chunkIndex < 0n || chunkIndex > MAX_UINT64) {
      throw new DurableLedgerInvariantError("transfer chunk_index is outside uint64 range");
    }
    materializeTransferExpiry(database, bundleStaging, transferUid, principalUid, at);
    const transaction = database.transaction(() => {
      const row = ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false);
      const transfer = row.transfer;
      if (transfer.direction !== TransferDirection.UPLOAD) {
        throw new DurableLedgerInvariantError("chunks can only be sent to upload transfers");
      }
      if (transfer.state !== TransferState.OPEN) {
        throw new DurableLedgerInvariantError("Transfer is not open");
      }
      const expectedLength = transferChunkLength(transfer, chunkIndex);
      if (chunkIndex > transfer.committedChunkCount || expectedLength < 0) {
        throw new DurableLedgerInvariantError("transfer chunk is not the next gap-free chunk");
      }
      if (data.byteLength !== expectedLength) {
        failTransferInsideTransaction(database, row, "invalid_chunk_size");
        return {
          transfer: row.transfer,
          failure: "transfer chunk has the wrong byte length",
          stageRef: row.domainKind === "bundle_import" ? row.stageRef : null,
        } as const;
      }
      if (row.domainKind === "bundle_import") {
        const staging = requireBundleStaging(bundleStaging);
        const stageRef = requireText(row.stageRef, "Bundle import stage_ref");
        const digest = new Uint8Array(createHash("sha256").update(data).digest());
        if (chunkIndex < transfer.committedChunkCount) {
          const existing = database.query(
            "SELECT data FROM transfer_chunks WHERE transfer_uid = ? AND chunk_index = ?").get(transferUid, encodeSequence(chunkIndex)) as { data: SQLiteBlob } | null;
          const offset = chunkIndex * transfer.chunkSizeBytes;
          if (
            existing === null ||
            !bytesEqual(existing.data, digest) ||
            !bytesEqual(staging.read(stageRef, offset, data.byteLength), data)
          ) {
            failTransferInsideTransaction(database, row, "conflicting_duplicate_chunk");
            return {
              transfer: row.transfer,
              failure: "transfer duplicate chunk conflicts with protected staged bytes",
              stageRef,
            } as const;
          }
          refreshTransferInsideTransaction(database, row, at);
          return { transfer: row.transfer } as const;
        }
        try {
          staging.appendTransferChunk(
            stageRef,
            chunkIndex,
            transfer.chunkSizeBytes,
            transfer.sizeBytes,
            data);
        } catch (error) {
          if (!(error instanceof BundleStagingError)) throw error;
          failTransferInsideTransaction(database, row, "protected_stage_conflict");
          return {
            transfer: row.transfer,
            failure: "protected Bundle staging rejected the chunk",
            stageRef,
          } as const;
        }
        database.query(
          "INSERT INTO transfer_chunks(transfer_uid, chunk_index, data) VALUES (?, ?, ?)").run(transferUid, encodeSequence(chunkIndex), digest);
        transfer.committedChunkCount += 1n;
        row.transfer = transfer;
        refreshTransferInsideTransaction(database, row, at);
        return { transfer: row.transfer } as const;
      }
      if (chunkIndex < transfer.committedChunkCount) {
        const existing = database.query(
          "SELECT data FROM transfer_chunks WHERE transfer_uid = ? AND chunk_index = ?").get(transferUid, encodeSequence(chunkIndex)) as { data: SQLiteBlob } | null;
        if (existing === null || !bytesEqual(existing.data, data)) {
          failTransferInsideTransaction(database, row, "conflicting_duplicate_chunk");
          return {
            transfer: row.transfer,
            failure: "transfer duplicate chunk conflicts with durable bytes",
          } as const;
        }
        refreshTransferInsideTransaction(database, row, at);
        return { transfer: row.transfer } as const;
      }
      database.query(
        "INSERT INTO transfer_chunks(transfer_uid, chunk_index, data) VALUES (?, ?, ?)").run(transferUid, encodeSequence(chunkIndex), data);
      transfer.committedChunkCount += 1n;
      row.transfer = transfer;
      refreshTransferInsideTransaction(database, row, at);
      return { transfer: row.transfer } as const;
    });
    try {
      const result = transaction.immediate();
      if (result.failure !== undefined) {
        if ("stageRef" in result && result.stageRef !== null) {
          requireBundleStaging(bundleStaging).destroy(result.stageRef);
        }
        throw new DurableLedgerInvariantError(result.failure);
      }
      return result.transfer;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerAbortTransferIdempotent(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    const transaction = database.transaction(() => {
      const replay = transferIdempotency(database, idempotency, AbortTransferResponseSchema);
      if (replay !== undefined) return { transfer: replay, replayed: true };
      const row = ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false);
      if (row.transfer.state === TransferState.COMPLETE) {
        throw new DurableLedgerInvariantError("completed Transfer cannot be aborted");
      }
      if (row.transfer.state === TransferState.OPEN) {
        failTransferInsideTransaction(database, row, "aborted");
      }
      insertIdempotencyResult(database, 
        idempotency,
        AbortTransferResponseSchema.typeName,
        toBinary(AbortTransferResponseSchema, create(AbortTransferResponseSchema, { transfer: row.transfer })));
      return {
        transfer: row.transfer,
        replayed: false,
        stageRef: row.domainKind.startsWith("bundle_") ? row.stageRef : null,
      };
    });
    try {
      const result = transaction.immediate();
      if ("stageRef" in result && result.stageRef !== null) {
        requireBundleStaging(bundleStaging).destroy(result.stageRef);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerReplayTransferPage(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  transferUid: string,
  principalUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
  at: Date = clock(),
): readonly EventEnvelope[] {
    if (fromSequence < 1n || !Number.isSafeInteger(limit) || limit < 1) {
      throw new DurableLedgerInvariantError("transfer replay coordinates are invalid");
    }
    const transaction = database.transaction(() => {
      const row = ownedTransfer(database, bundleStaging, transferUid, principalUid, at, true);
      const transfer = row.transfer;
      if (transfer.direction !== TransferDirection.DOWNLOAD || transfer.state !== TransferState.COMPLETE) {
        throw new DurableLedgerInvariantError("Transfer stream is not a completed download");
      }
      const last = transfer.chunkCount + 1n;
      const through = throughSequence ?? last;
      if (through < fromSequence || through > last) return [];
      const bytes = row.domainKind === "bundle_export"
        ? undefined
        : downloadTransferBytes(database, row);
      if (row.domainKind === "bundle_export") {
        const staging = requireBundleStaging(bundleStaging);
        const stageRef = requireText(row.stageRef, "Bundle export stage_ref");
        if (!staging.isSealed(stageRef)) {
          throw new DurableLedgerInvariantError("Bundle export stage is not sealed");
        }
        staging.seal(stageRef, transfer.sizeBytes, transfer.contentSha256);
      }
      const envelopes: EventEnvelope[] = [];
      for (let sequence = fromSequence; sequence <= through && envelopes.length < limit; sequence += 1n) {
        if (sequence === last) {
          envelopes.push(create(EventEnvelopeSchema, {
            stream: { scopeUid: transferUid, kind: StreamKind.TRANSFER },
            seq: sequence,
            emittedAt: timestamp(new Date(row.createdAtMs)),
            event: { case: "end", value: create(StreamEndSchema, { reason: "transfer_complete" }) },
          }));
        } else {
          const index = sequence - 1n;
          const start = Number(index * transfer.chunkSizeBytes);
          const length = Number(
            transfer.sizeBytes - BigInt(start) < transfer.chunkSizeBytes
              ? transfer.sizeBytes - BigInt(start)
              : transfer.chunkSizeBytes);
          const data = row.domainKind === "bundle_export"
            ? requireBundleStaging(bundleStaging).read(
              requireText(row.stageRef, "Bundle export stage_ref"),
              BigInt(start),
              length)
            : bytes!.slice(start, start + length);
          envelopes.push(create(EventEnvelopeSchema, {
            stream: { scopeUid: transferUid, kind: StreamKind.TRANSFER },
            seq: sequence,
            emittedAt: timestamp(new Date(row.createdAtMs)),
            event: {
              case: "transfer",
              value: create(TransferChunkSchema, { chunkIndex: index, data }),
            },
          }));
        }
      }
      return envelopes;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }
