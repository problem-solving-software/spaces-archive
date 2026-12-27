import {
  clone,
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";

import {
  AnnotationSchema,
  AskSchema,
  DispatchStatus,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  MemoryEntry,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactSchema,
  ArtifactVersionSchema,
  MemoryEntrySchema,
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveMemoryEntryResponseSchema,
  BeginArtifactDownloadResponseSchema,
  BeginArtifactUploadResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import type {
  Principal,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  BundleStagingError,
} from "./bundle-staging.ts";

import {
  PrincipalAuthorizationMirrorRow,
  TransferDatabaseRow,
  bytesEqual,
  canonicalSql,
  compareAnnotationOrder,
  decodeSequence,
  decodeStoredCanonical,
  decodeTransferRow,
  normalizeSQLiteError,
  principalAuthorizationChangeFromMirrorRow,
  requireText,
  requireUID,
  timestampDate,
  transferChunkLength,
  validatePrincipalAuthorizationChangeInput,
  validateTransfer,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableContentEvictedError,
  DurableArtifactQuotaError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
  requireLiveSpace,
  requireMutableSpace,
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import {
  validateArtifactOrigin,
  writeTransferRow,
  memoryLastSequenceInsideTransaction,
  readJoinedMessages,
} from "./durable-space-ledger-validators.ts";
import {
  readMessages,
  transferIdempotency,
  insertTransfer,
  requireBundleStaging,
} from "./durable-ledger-ops.ts";
import {
  ledgerAbortTransferIdempotent,
  ledgerArchiveMemoryEntryIdempotencyResult,
  ledgerBeginBundleExportDownloadIdempotent,
  ledgerBeginBundleImportUploadIdempotent,
  ledgerFailBundleImportTransfer,
  ledgerFindCurrentMemoryEntryByKey,
  ledgerGetArtifact,
  ledgerGetTransfer,
  ledgerListArtifacts,
  ledgerMemoryAt,
  ledgerMemoryStreamBoundary,
  ledgerPreflightBundleImportCommit,
  ledgerPrincipalAuthorizationMirrorHead,
  ledgerReplayAcceptedMemorySubscriptionPage,
  ledgerReplayBundleExport,
  ledgerReplayMemoryPage,
  ledgerReplayTransferPage,
  ledgerSendTransferChunk,
  ledgerSweepBundleStages,
  ledgerTransferDomain,
  ledgerWriteMemoryEntryIdempotencyResult,
} from "./durable-ledger-api.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableArtifactProjection,
  DurableArtifactQuery,
  DurableArtifactRecord,
  DurableBundleExportDownload,
  DurableBundleImportCommitPreflight,
  DurableBundleImportUpload,
  DurableIdempotencyKey,
  DurableMemoryProjection,
  DurableStreamBoundary,
  DurableTransferDomainKind,
  IdempotentTransferResult,
} from "./durable-space-ledger.ts";
import {
  DurableArtifactUpload,
} from "./durable-space-ledger.ts";
import {
  DurableArtifactDownload,
  DurableArtifactLimits,
  DurableBundleExportSnapshot,
} from "./durable-space-ledger.ts";

import {
  lgcLastSequence,
  type lgcCtx,
} from "./dlctx-misc.ts";
import {
  lgcArtifactStoreUsage,
} from "./dlctx-usage.ts";
import {
  lgcFindSpace,
} from "./y-dlctx-group9-group1.ts";

export function lgcPrincipalAuthorizationMirrorHead(
  ctx: lgcCtx,

): PrincipalAuthorizationHead | undefined {
    return ledgerPrincipalAuthorizationMirrorHead(ctx.database);
  }

export function lgcValidatePrincipalAuthorizationMirrorInsideTransaction(
  ctx: lgcCtx,

): void {
    for (
      const [name, expected] of [
        [
          "principal_authorization_mirror_changes_update",
          `CREATE TRIGGER principal_authorization_mirror_changes_update
           BEFORE UPDATE ON principal_authorization_mirror_changes BEGIN
             SELECT RAISE(ABORT, 'Principal authorization mirror is append-only');
           END`,
        ],
        [
          "principal_authorization_mirror_changes_delete",
          `CREATE TRIGGER principal_authorization_mirror_changes_delete
           BEFORE DELETE ON principal_authorization_mirror_changes BEGIN
             SELECT RAISE(ABORT, 'Principal authorization mirror is append-only');
           END`,
        ],
      ] as const
    ) {
      const trigger = ctx.database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
      if (canonicalSql(trigger?.sql ?? null) !== canonicalSql(expected)) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror trigger is invalid");
      }
    }
    const head = lgcPrincipalAuthorizationMirrorHead(ctx);
    const rows = ctx.database.query(
      `SELECT seq, host_uid, principal_uid, principal_message, local_owner,
              disabled_at_ms, kind, previous_digest_sha256, row_digest_sha256,
              committed_at_ms
       FROM principal_authorization_mirror_changes ORDER BY seq`).all() as PrincipalAuthorizationMirrorRow[];
    if (rows.length === 0) {
      if (head !== undefined) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror head has no history");
      }
      return;
    }
    let previousDigest = new Uint8Array(32);
    const current = new Map<string, Principal>();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const principal = decodeStoredCanonical(
        PrincipalSchema,
        row.principal_message,
        "stored Principal authorization mirror is invalid");
      const change = principalAuthorizationChangeFromMirrorRow(row, principal);
      validatePrincipalAuthorizationChangeInput(change);
      if (
        row.seq !== index + 1 ||
        !bytesEqual(row.previous_digest_sha256, previousDigest) ||
        !bytesEqual(
          row.row_digest_sha256,
          principalAuthorizationChangeDigestSha256(change))
      ) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror chain is invalid");
      }
      const prior = current.get(row.principal_uid);
      if (row.kind === "created") {
        if (prior !== undefined) {
          throw new DurableLedgerInvariantError(
            "Principal authorization mirror recreates a Principal");
        }
      } else {
        if (prior === undefined || prior.disabledAt !== undefined) {
          throw new DurableLedgerInvariantError(
            "Principal authorization mirror disable transition is invalid");
        }
        if (
          prior.principalUid !== principal.principalUid ||
          prior.localOwner !== principal.localOwner
        ) {
          throw new DurableLedgerInvariantError(
            "Principal authorization mirror changes immutable identity");
        }
      }
      current.set(row.principal_uid, principal);
      previousDigest = new Uint8Array(row.row_digest_sha256);
    }
    const last = rows.at(-1)!;
    if (
      head === undefined ||
      head.hostUid !== last.host_uid ||
      head.lastSeq !== last.seq ||
      !bytesEqual(head.lastDigestSha256, last.row_digest_sha256) ||
      rows.some((row) => row.host_uid !== head.hostUid)
    ) {
      throw new DurableLedgerInvariantError(
        "Principal authorization mirror head is invalid");
    }
  }

export function lgcMemoryStreamBoundary(
  ctx: lgcCtx,
  spaceUid: string,
): DurableStreamBoundary {
    return ledgerMemoryStreamBoundary(ctx.database, spaceUid);
  }

export function lgcReplayMemoryPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayMemoryPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcReplayAcceptedMemorySubscriptionPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayAcceptedMemorySubscriptionPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcGetArtifact(
  ctx: lgcCtx,
  artifactUid: string,
): DurableArtifactRecord {
    return ledgerGetArtifact(ctx.database, artifactUid);
  }

export function lgcListArtifacts(
  ctx: lgcCtx,
  spaceUid: string,
  query: DurableArtifactQuery = {},
  asOfSequence?: bigint,
): DurableArtifactProjection {
    return ledgerListArtifacts(ctx.database, spaceUid, query, asOfSequence);
  }

export function lgcBeginArtifactUploadIdempotent(
  ctx: lgcCtx,
  input: DurableArtifactUpload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    validateTransfer(input.transfer, TransferDirection.UPLOAD);
    requireUID(input.principalUid, "transfer principal_uid");
    requireUID(input.artifactUid, "artifact_uid");
    if (input.mediaType.length === 0) throw new DurableLedgerInvariantError("media_type must not be empty");
    const transaction = ctx.database.transaction(() => {
      const replay = transferIdempotency(ctx.database, idempotency, BeginArtifactUploadResponseSchema);
      if (replay !== undefined) return { transfer: replay, replayed: true };
      const artifact = readRequired(ctx.database, "artifacts", "artifact_uid", input.artifactUid, ArtifactSchema);
      requireMutableSpace(ctx.database, artifact.spaceUid);
      if (artifact.archivedAt !== undefined) throw new DurableLedgerInvariantError("Artifact is archived");
      validateArtifactOrigin(ctx.database, artifact.spaceUid, input.turnUid, input.dispatchUid);
      lgcValidateArtifactLimits(ctx, artifact.spaceUid, input.transfer.sizeBytes, input.limits, input.transfer.contentSha256);
      insertTransfer(ctx.database, ctx.clock, input.transfer, input.principalUid, {
        kind: "artifact_upload",
        artifactUid: input.artifactUid,
        mediaType: input.mediaType,
        ...(input.turnUid === undefined ? {} : { turnUid: input.turnUid }),
        ...(input.dispatchUid === undefined ? {} : { dispatchUid: input.dispatchUid }),
      });
      insertIdempotencyResult(ctx.database, 
        idempotency,
        BeginArtifactUploadResponseSchema.typeName,
        toBinary(BeginArtifactUploadResponseSchema, create(BeginArtifactUploadResponseSchema, { transfer: input.transfer })));
      return { transfer: clone(TransferSchema, input.transfer), replayed: false };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcBeginArtifactDownloadIdempotent(
  ctx: lgcCtx,
  input: DurableArtifactDownload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    validateTransfer(input.transfer, TransferDirection.DOWNLOAD);
    requireUID(input.principalUid, "transfer principal_uid");
    const transaction = ctx.database.transaction(() => {
      const replay = transferIdempotency(ctx.database, idempotency, BeginArtifactDownloadResponseSchema);
      if (replay !== undefined) return { transfer: replay, replayed: true };
      const { artifact, versions } = lgcGetArtifact(ctx, input.artifactUid);
      const version = versions.find((candidate) => candidate.version === input.version);
      if (!version) throw new DurableLedgerInvariantError("ArtifactVersion does not exist");
      if (version.contentEvicted) {
        throw new DurableContentEvictedError(artifact.artifactUid, version.version);
      }
      const blob = ctx.database.query(
        "SELECT bytes FROM artifact_blobs WHERE content_sha256 = ?").get(version.contentSha256) as { bytes: SQLiteBlob } | null;
      if (blob === null) {
        throw new DurableLedgerInvariantError("retained ArtifactVersion content is missing");
      }
      if (
        input.transfer.state !== TransferState.COMPLETE ||
        input.transfer.committedChunkCount !== 0n ||
        input.transfer.sizeBytes !== version.sizeBytes ||
        !bytesEqual(input.transfer.contentSha256, version.contentSha256)
      ) throw new DurableLedgerInvariantError("download Transfer does not match ArtifactVersion");
      insertTransfer(ctx.database, ctx.clock, input.transfer, input.principalUid, {
        kind: "artifact_download",
        artifactUid: artifact.artifactUid,
        artifactVersion: version.version,
      });
      ctx.database.query(
        "INSERT INTO transfer_payloads(transfer_uid, bytes) VALUES (?, ?)").run(input.transfer.transferUid, blob.bytes);
      insertIdempotencyResult(ctx.database, 
        idempotency,
        BeginArtifactDownloadResponseSchema.typeName,
        toBinary(BeginArtifactDownloadResponseSchema, create(BeginArtifactDownloadResponseSchema, { transfer: input.transfer })));
      return { transfer: clone(TransferSchema, input.transfer), replayed: false };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcBeginBundleImportUploadIdempotent(
  ctx: lgcCtx,
  input: DurableBundleImportUpload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return ledgerBeginBundleImportUploadIdempotent(ctx.database, ctx.bundleStaging, ctx.clock, input, idempotency);
  }

export function lgcBeginBundleExportDownloadIdempotent(
  ctx: lgcCtx,
  input: DurableBundleExportDownload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return ledgerBeginBundleExportDownloadIdempotent(ctx.database, ctx.bundleStaging, ctx.clock, input, idempotency);
  }

export function lgcReplayBundleExport(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): Transfer | undefined {
    return ledgerReplayBundleExport(ctx.database, idempotency);
  }

export function lgcGetTransfer(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): Transfer {
    return ledgerGetTransfer(ctx.database, ctx.bundleStaging, ctx.clock, transferUid, principalUid, at);
  }

export function lgcTransferDomain(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): DurableTransferDomainKind {
    return ledgerTransferDomain(ctx.database, ctx.bundleStaging, ctx.clock, transferUid, principalUid, at);
  }

export function lgcPreflightBundleImportCommit(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): DurableBundleImportCommitPreflight {
    return ledgerPreflightBundleImportCommit(ctx.database, ctx.bundleStaging, transferUid, principalUid, at, idempotency);
  }

export function lgcFailBundleImportTransfer(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  reason: string,
  at: Date = ctx.clock(),
): Transfer {
    return ledgerFailBundleImportTransfer(ctx.database, ctx.bundleStaging, ctx.clock, transferUid, principalUid, reason, at);
  }

export function lgcSweepBundleStages(
  ctx: lgcCtx,
  at: Date = ctx.clock(),
): readonly string[] {
    return ledgerSweepBundleStages(ctx.database, ctx.bundleStaging, ctx.clock, at);
  }

export function lgcSendTransferChunk(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  chunkIndex: bigint,
  data: Uint8Array,
  at: Date = ctx.clock(),
): Transfer {
    return ledgerSendTransferChunk(ctx.database, ctx.bundleStaging, ctx.clock, transferUid, principalUid, chunkIndex, data, at);
  }

export function lgcAbortTransferIdempotent(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return ledgerAbortTransferIdempotent(ctx.database, ctx.bundleStaging, transferUid, principalUid, at, idempotency);
  }

export function lgcTransferStreamBoundary(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): DurableStreamBoundary {
    const transfer = lgcGetTransfer(ctx, transferUid, principalUid, at);
    if (transfer.direction !== TransferDirection.DOWNLOAD || transfer.state !== TransferState.COMPLETE) {
      throw new DurableLedgerInvariantError("Transfer stream is not a completed download");
    }
    return { lastSequence: transfer.chunkCount + 1n, retentionFloorSequence: 1n };
  }

export function lgcReplayTransferPage(
  ctx: lgcCtx,
  transferUid: string,
  principalUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
  at: Date = ctx.clock(),
): readonly EventEnvelope[] {
    return ledgerReplayTransferPage(ctx.database, ctx.bundleStaging, ctx.clock, transferUid, principalUid, fromSequence, limit, throughSequence, at);
  }

export function lgcWriteMemoryEntryIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof WriteMemoryEntryResponseSchema> | undefined {
    return ledgerWriteMemoryEntryIdempotencyResult(ctx.database, idempotency);
  }

export function lgcFindMemoryEntry(
  ctx: lgcCtx,
  memoryEntryUid: string,
): MemoryEntry | undefined {
    requireUID(memoryEntryUid, "memory_entry_uid");
    const existing = readOptional(ctx.database, 
      "memory_entries",
      "memory_entry_uid",
      memoryEntryUid,
      MemoryEntrySchema);
    if (existing === undefined || lgcFindSpace(ctx, existing.spaceUid) === undefined) {
      return undefined;
    }
    return existing;
  }

export function lgcFindCurrentMemoryEntryByKey(
  ctx: lgcCtx,
  spaceUid: string,
  key: string,
): MemoryEntry | undefined {
    return ledgerFindCurrentMemoryEntryByKey(ctx.database, spaceUid, key);
  }

export function lgcMemoryAt(
  ctx: lgcCtx,
  spaceUid: string,
  sequence: bigint,
): DurableMemoryProjection {
    return ledgerMemoryAt(ctx.database, spaceUid, sequence);
  }

export function lgcArchiveMemoryEntryIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof ArchiveMemoryEntryResponseSchema> | undefined {
    return ledgerArchiveMemoryEntryIdempotencyResult(ctx.database, idempotency);
  }

export function lgcWithBundleExportSnapshot<T>(
  ctx: lgcCtx,
  spaceUid: string,
  body: (snapshot: DurableBundleExportSnapshot) => T,
): T {
    const transaction = ctx.database.transaction(() => {
      const space = requireLiveSpace(ctx.database, spaceUid);
      const conversationAsOfSequence = lgcLastSequence(ctx, spaceUid);
      const participants = readJoinedMessages(ctx.database, 
        "SELECT p.message FROM participants p JOIN space_participants sp ON sp.participant_uid = p.participant_uid WHERE sp.space_uid = ? ORDER BY p.participant_uid",
        spaceUid,
        ParticipantSchema);
      const threads = readMessages(ctx.database, 
        "threads", "space_uid", spaceUid, "thread_uid", ThreadSchema);
      const turns = readMessages(ctx.database, 
        "turns", "space_uid", spaceUid, "turn_uid", TurnSchema);
      const dispatches = readMessages(ctx.database, 
        "dispatches", "space_uid", spaceUid, "dispatch_uid", DispatchSchema);
      const annotations = readJoinedMessages(ctx.database, 
        "SELECT a.message FROM annotations a JOIN turns t ON t.turn_uid = a.turn_uid WHERE t.space_uid = ? ORDER BY a.turn_uid, a.kind, a.participant_uid, a.reaction_key",
        spaceUid,
        AnnotationSchema).sort(compareAnnotationOrder);
      const asks = readMessages(ctx.database, 
        "asks", "space_uid", spaceUid, "ask_uid", AskSchema);
      const liveTransferRows = ctx.database.query(
        `SELECT t.message
         FROM transfers t
         LEFT JOIN artifacts a ON a.artifact_uid = t.artifact_uid
         WHERE t.space_uid = ? OR a.space_uid = ?`).all(spaceUid, spaceUid) as Array<{ message: SQLiteBlob }>;
      const now = ctx.clock();
      if (
        asks.length !== 0 ||
        liveTransferRows.some(({ message }) => {
          const transfer = fromBinary(TransferSchema, message);
          return transfer.state === TransferState.OPEN &&
            timestampDate(transfer.expiresAt, "Transfer.expires_at").getTime() > now.getTime();
        }) ||
        turns.some((turn) => ![
          TurnStatus.COMPLETED,
          TurnStatus.FAILED,
          TurnStatus.CANCELLED,
          TurnStatus.REJECTED,
        ].includes(turn.status)) ||
        dispatches.some((dispatch) =>
          dispatch.askUid !== undefined || ![
            DispatchStatus.COMPLETED,
            DispatchStatus.PARTIAL,
            DispatchStatus.FAILED,
          ].includes(dispatch.status)
        )
      ) throw new DurableLedgerInvariantError("Space is not quiescent for Bundle export");
      const memoryAsOfSequence = memoryLastSequenceInsideTransaction(ctx.database, spaceUid);
      const memories = readMessages(ctx.database, 
        "memory_entries",
        "space_uid",
        spaceUid,
        "memory_entry_uid",
        MemoryEntrySchema);
      const artifactRows = readMessages(ctx.database, 
        "artifacts",
        "space_uid",
        spaceUid,
        "artifact_uid",
        ArtifactSchema);
      const artifacts = artifactRows.map((artifact) => ({
        artifact,
        versions: (ctx.database.query(
          "SELECT message FROM artifact_versions WHERE artifact_uid = ? ORDER BY version").all(artifact.artifactUid) as Array<{ message: SQLiteBlob }>).map(({ message }) =>
          fromBinary(ArtifactVersionSchema, message)
        ),
      }));
      const requiredBlobs = new Map<string, { sizeBytes: bigint; sha256: Uint8Array }>();
      for (const record of artifacts) {
        for (const version of record.versions) {
          if (version.contentEvicted) continue;
          requiredBlobs.set(Buffer.from(version.contentSha256).toString("hex"), {
            sizeBytes: version.sizeBytes,
            sha256: new Uint8Array(version.contentSha256),
          });
        }
      }
      const contentBlobs = [...requiredBlobs.values()].map((blob) => ({
        ...blob,
        read: (offset: bigint, length: number): Uint8Array => {
          if (offset < 0n || !Number.isSafeInteger(length) || length < 0 ||
              offset + BigInt(length) > blob.sizeBytes) {
            throw new DurableLedgerInvariantError("Bundle content blob read exceeds extent");
          }
          const row = ctx.database.query(
            "SELECT substr(bytes, ?, ?) AS bytes FROM artifact_blobs WHERE content_sha256 = ?").get(Number(offset) + 1, length, blob.sha256) as { bytes: SQLiteBlob } | null;
          if (row === null || row.bytes.byteLength !== length) {
            throw new DurableLedgerInvariantError("Bundle content blob is unavailable");
          }
          return new Uint8Array(row.bytes);
        },
      }));
      return body({
        space,
        participants,
        threads,
        turns,
        dispatches,
        annotations,
        memories,
        artifacts,
        contentBlobs,
        conversationAsOfSequence,
        memoryAsOfSequence,
      });
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcValidateArtifactLimits(
  ctx: lgcCtx,
  spaceUid: string,
  sizeBytes: bigint,
  limits: DurableArtifactLimits,
  contentSha256: Uint8Array,
): void {
    if (limits.maxArtifactBytes < 1n || sizeBytes > limits.maxArtifactBytes) {
      throw new DurableArtifactQuotaError(
        spaceUid,
        limits.maxArtifactBytes,
        lgcArtifactStoreUsage(ctx, spaceUid),
        sizeBytes);
    }
    if (limits.quotaBytes === undefined) return;
    const used = lgcArtifactStoreUsage(ctx, spaceUid);
    const alreadyReferenced = ctx.database.query(
      `SELECT 1 FROM artifact_versions v JOIN artifacts a ON a.artifact_uid = v.artifact_uid
       WHERE a.space_uid = ? AND v.content_sha256 = ? AND v.content_evicted = 0 LIMIT 1`).get(spaceUid, contentSha256) !== null;
    const requested = alreadyReferenced ? 0n : sizeBytes;
    if (used + requested > limits.quotaBytes) {
      throw new DurableArtifactQuotaError(spaceUid, limits.quotaBytes, used, requested);
    }
  }

export function lgcReconcileBundleStages(
  ctx: lgcCtx,
  at: Date,
): void {
    const staging = requireBundleStaging(ctx.bundleStaging);
    const rows = ctx.database.query(
      "SELECT * FROM transfers WHERE stage_ref IS NOT NULL ORDER BY transfer_uid").all() as TransferDatabaseRow[];
    for (const raw of rows) {
      const row = decodeTransferRow(raw);
      const stageRef = requireText(row.stageRef, "Bundle stage_ref");
      const expiresAt = timestampDate(row.transfer.expiresAt, "Transfer.expires_at");
      if (expiresAt.getTime() <= at.getTime()) {
        if (row.domainKind === "bundle_import" && row.transfer.state === TransferState.OPEN) {
          row.transfer.state = TransferState.FAILED;
          row.failureCode = "expired";
          const transaction = ctx.database.transaction(() => writeTransferRow(ctx.database, row));
          transaction.immediate();
        }
        continue;
      }
      if (row.domainKind === "bundle_import" && row.transfer.state !== TransferState.OPEN) {
        staging.destroy(stageRef);
        continue;
      }
      if (row.domainKind === "bundle_export" && row.transfer.state !== TransferState.COMPLETE) {
        staging.destroy(stageRef);
        continue;
      }
      try {
        if (!staging.exists(stageRef)) throw new BundleStagingError("live Bundle stage is missing");
        if (row.domainKind === "bundle_export") {
          if (row.transfer.state !== TransferState.COMPLETE || !staging.isSealed(stageRef)) {
            throw new BundleStagingError("Bundle export stage is not sealed and complete");
          }
          staging.seal(stageRef, row.transfer.sizeBytes, row.transfer.contentSha256);
          continue;
        }
        if (row.domainKind !== "bundle_import" || row.transfer.state !== TransferState.OPEN) {
          throw new BundleStagingError("Bundle import stage is not open");
        }
        const sealed = staging.isSealed(stageRef);
        const committedExtent = row.transfer.committedChunkCount * row.transfer.chunkSizeBytes < row.transfer.sizeBytes
          ? row.transfer.committedChunkCount * row.transfer.chunkSizeBytes
          : row.transfer.sizeBytes;
        const nextExtent = committedExtent === row.transfer.sizeBytes
          ? committedExtent
          : committedExtent + BigInt(transferChunkLength(row.transfer, row.transfer.committedChunkCount));
        const actualExtent = staging.size(stageRef);
        if (
          sealed
            ? row.transfer.committedChunkCount !== row.transfer.chunkCount ||
              actualExtent !== row.transfer.sizeBytes
            : actualExtent < committedExtent || actualExtent > nextExtent
        ) {
          throw new BundleStagingError("Bundle import stage extent disagrees with durable high-water");
        }
        if (sealed) staging.seal(stageRef, row.transfer.sizeBytes, row.transfer.contentSha256);
        const chunks = ctx.database.query(
          "SELECT chunk_index, data FROM transfer_chunks WHERE transfer_uid = ? ORDER BY chunk_index").all(row.transfer.transferUid) as Array<{ chunk_index: SQLiteBlob; data: SQLiteBlob }>;
        if (BigInt(chunks.length) !== row.transfer.committedChunkCount) {
          throw new BundleStagingError("Bundle import chunk metadata disagrees with durable high-water");
        }
        for (let index = 0; index < chunks.length; index += 1) {
          const chunkIndex = decodeSequence(chunks[index]!.chunk_index);
          if (chunkIndex !== BigInt(index) || chunks[index]!.data.byteLength !== 32) {
            throw new BundleStagingError("Bundle import chunk metadata is malformed");
          }
          const length = transferChunkLength(row.transfer, chunkIndex);
          const bytes = staging.read(stageRef, chunkIndex * row.transfer.chunkSizeBytes, length);
          const digest = new Uint8Array(createHash("sha256").update(bytes).digest());
          if (!bytesEqual(digest, chunks[index]!.data)) {
            throw new BundleStagingError("Bundle import stage conflicts with durable chunk metadata");
          }
        }
      } catch (error) {
        if (!(error instanceof BundleStagingError)) throw error;
        row.transfer.state = TransferState.FAILED;
        row.failureCode = "protected_stage_reconciliation_failed";
        const transaction = ctx.database.transaction(() => writeTransferRow(ctx.database, row));
        transaction.immediate();
        staging.destroy(stageRef);
      }
    }
    lgcSweepBundleStages(ctx, at);
  }
