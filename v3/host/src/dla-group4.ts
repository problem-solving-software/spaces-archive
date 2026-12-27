/**
 * Public ledger operations extracted from DurableSpaceLedgerRepository.

 * The class keeps every public method as a thin delegating wrapper with its exact
 * original signature, so all importers are unaffected.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";

import {
  ContentPartSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnCompletionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  CompleteExecutionLeaseRequest,
  CompleteExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  CompleteExecutionLeaseRequestSchema,
  CompleteExecutionLeaseResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import type {
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  CommitTransferResponseSchema,
  ExportSpaceResponseSchema,
  ImportSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import {
  BudgetSchema,
  BudgetScopeSchema,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  type BundleStagingStore,
} from "./bundle-staging.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  requireVerifiedWorkerGenerationTeardown,
  type VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";
import {
  bytesEqual,
  canonicalBudgetPreconsumeGenerationTeardownReceipt,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  normalizeSQLiteError,
  optionalMessageEquals,
  requireMessage,
  requireStageableTransfer,
  requireText,
  requireTypedUID,
  requireUID,
  timestamp,
  timestampDate,
  turnUsageHasNonzeroValue,
  usageAttributionMatchesExecution,
  validateTransfer,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  requireLiveSpace,
  idempotencyRow,
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import {
  budgetPreconsumeGenerationTeardownIdentityInsideTransaction,
  isBundleStageOwned,
  validateStoredBudgetMirrors,
} from "./durable-space-ledger-validators.ts";
import {
  ownedTransfer,
  materializeTransferExpiry,
  requireMatchingIdempotency,
  insertPreconsumeGenerationTeardownRequestInsideTransaction,
  transferIdempotency,
  readBudgetPreconsumeGenerationTeardownInsideTransaction,
  insertTransfer,
  requireBundleStaging,
} from "./durable-ledger-ops.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  BudgetAdmissionRuntimePolicy,
  BudgetPreconsumeGenerationTeardown,
  BudgetPreconsumeGenerationTeardownReceipt,
  BudgetPreconsumeGenerationTeardownRequest,
  BudgetStorageLimits,
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

import {
  DurableBundleExportDownload,
  DurableBundleImportCommitPreflight,
  DurableBundleImportUpload,
  IdempotentTransferResult,
} from "./durable-space-ledger.ts";

export function ledgerBudgetStorageLimits(
  _database: Database,
  budgetStorageLimits: BudgetStorageLimits,
): BudgetStorageLimits {
    return { ...budgetStorageLimits };
  }

export function ledgerBudgetAdmissionRuntimeAvailable(
  _database: Database,
  budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined,
): boolean {
    return budgetAdmissionRuntimePolicy !== undefined;
  }

export function ledgerFindBudgetAuthorizationScope(
  database: Database,
  budgetUid: string,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    requireTypedUID(budgetUid, "bgt", "budget_uid");
    const row = database.query(
      "SELECT message FROM budgets WHERE budget_uid = ?").get(budgetUid) as { message: SQLiteBlob } | null;
    if (row === null) return undefined;
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.message,
      "stored Budget is invalid");
    validateStoredBudgetMirrors(database, budget);
    return clone(
      BudgetScopeSchema,
      requireMessage(budget.scope, "Budget.scope"));
  }

export function ledgerFindBudgetAuthorizationScopeAtRevision(
  database: Database,
  budgetUid: string,
  revisionCount: number,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    requireTypedUID(budgetUid, "bgt", "budget_uid");
    if (
      !Number.isSafeInteger(revisionCount) ||
      revisionCount <= 0 ||
      revisionCount > 0xffff_ffff
    ) {
      throw new DurableLedgerInvariantError(
        "Budget revision_count is invalid");
    }
    const row = database.query(
      `SELECT message FROM budget_revisions
       WHERE budget_uid = ? AND revision_count = ?`).get(budgetUid, revisionCount) as { message: SQLiteBlob } | null;
    if (row === null) return undefined;
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.message,
      "stored Budget revision is invalid");
    if (
      budget.budgetUid !== budgetUid ||
      budget.revisionCount !== revisionCount
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget revision identity is invalid");
    }
    return clone(
      BudgetScopeSchema,
      requireMessage(budget.scope, "Budget.scope"));
  }

export function ledgerFindExecutionLease(
  database: Database,
  executionLeaseUid: string,
): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined {
    const row = database.query(
      "SELECT state, message FROM execution_leases WHERE execution_lease_uid = ?").get(executionLeaseUid) as { state: number; message: SQLiteBlob } | null;
    return row === null ? undefined : {
      lease: fromBinary(ExecutionLeaseSchema, row.message),
      state: row.state as ExecutionLeaseState,
    };
  }

export function ledgerBeginBudgetPreconsumeGenerationTeardown(
  database: Database,
  clock: () => Date,
  predecessorExecutionLeaseUid: string,
  idempotencyKey: string,
  at: Date = clock(),
): BudgetPreconsumeGenerationTeardownRequest {
    requireUID(
      predecessorExecutionLeaseUid,
      "predecessor_execution_lease_uid");
    requireUID(idempotencyKey, "idempotency_key");
    const requestedAt = timestamp(at);
    const transaction = database.transaction(() => {
      const existing = readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
        predecessorExecutionLeaseUid);
      if (existing !== undefined) {
        if (existing.request.idempotencyKey !== idempotencyKey) {
          throw new DurableLedgerInvariantError(
            "Budget pre-consume generation teardown request conflicts");
        }
        if (existing.receipt === undefined) {
          budgetPreconsumeGenerationTeardownIdentityInsideTransaction(database, 
            predecessorExecutionLeaseUid,
            true);
        }
        return existing.request;
      }
      const identity =
        budgetPreconsumeGenerationTeardownIdentityInsideTransaction(database, 
          predecessorExecutionLeaseUid,
          true);
      return insertPreconsumeGenerationTeardownRequestInsideTransaction(database, 
        identity,
        idempotencyKey,
        requestedAt);
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFindBudgetPreconsumeGenerationTeardown(
  database: Database,
  predecessorExecutionLeaseUid: string,
): BudgetPreconsumeGenerationTeardown | undefined {
    requireUID(
      predecessorExecutionLeaseUid,
      "predecessor_execution_lease_uid");
    return readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
      predecessorExecutionLeaseUid);
  }

export function ledgerListPendingBudgetPreconsumeGenerationTeardowns(
  database: Database,
): readonly BudgetPreconsumeGenerationTeardownRequest[] {
    const rows = database.query(
      `SELECT request.predecessor_execution_lease_uid
       FROM budget_preconsume_generation_teardown_requests AS request
       LEFT JOIN budget_preconsume_generation_teardown_receipts AS receipt
         ON receipt.predecessor_execution_lease_uid =
            request.predecessor_execution_lease_uid
       WHERE receipt.predecessor_execution_lease_uid IS NULL
       ORDER BY request.predecessor_execution_lease_uid`).all() as Array<{ predecessor_execution_lease_uid: string }>;
    return rows.map(({ predecessor_execution_lease_uid }) => {
      const value =
        readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
          predecessor_execution_lease_uid);
      if (value === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget pre-consume generation teardown request disappeared");
      }
      return value.request;
    });
  }

export function ledgerConfirmBudgetPreconsumeGenerationTeardown(
  database: Database,
  clock: () => Date,
  predecessorExecutionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = clock(),
): BudgetPreconsumeGenerationTeardownReceipt {
    requireUID(
      predecessorExecutionLeaseUid,
      "predecessor_execution_lease_uid");
    const trusted = requireVerifiedWorkerGenerationTeardown(teardown);
    const recordedAt = timestamp(at);
    const transaction = database.transaction(() => {
      const current =
        readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
          predecessorExecutionLeaseUid);
      if (current === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget pre-consume generation teardown request is missing");
      }
      if (
        trusted.workerGeneration !== current.request.workerGeneration ||
        !bytesEqual(
          trusted.teardownRequestSha256,
          current.request.requestSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "Budget pre-consume generation teardown proof conflicts");
      }
      if (current.receipt !== undefined) return current.receipt;
      budgetPreconsumeGenerationTeardownIdentityInsideTransaction(database, 
        predecessorExecutionLeaseUid,
        true);
      const nativeProofSha256 = createHash("sha256")
        .update(trusted.nativeProof)
        .digest();
      const fields = {
        predecessorExecutionLeaseUid,
        workerGeneration: trusted.workerGeneration,
        teardownRequestSha256: current.request.requestSha256,
        nativeProof: trusted.nativeProof,
        nativeProofSha256,
        observedAt: recordedAt,
        recordedAt,
      };
      const receiptBytes =
        canonicalBudgetPreconsumeGenerationTeardownReceipt(fields);
      const receiptSha256 = createHash("sha256")
        .update(receiptBytes)
        .digest();
      database.query(
        `INSERT INTO budget_preconsume_generation_teardown_receipts(
           predecessor_execution_lease_uid, worker_generation,
           teardown_request_sha256, native_proof, native_proof_sha256,
           observed_at, recorded_at, receipt_sha256, receipt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        predecessorExecutionLeaseUid,
        encodeSequence(trusted.workerGeneration),
        current.request.requestSha256,
        trusted.nativeProof,
        nativeProofSha256,
        canonicalProtoBytes(TimestampSchema, recordedAt),
        canonicalProtoBytes(TimestampSchema, recordedAt),
        receiptSha256,
        receiptBytes);
      return {
        ...fields,
        teardownRequestSha256:
          Uint8Array.from(fields.teardownRequestSha256),
        nativeProof: Uint8Array.from(fields.nativeProof),
        nativeProofSha256: Uint8Array.from(nativeProofSha256),
        observedAt: clone(TimestampSchema, recordedAt),
        recordedAt: clone(TimestampSchema, recordedAt),
        receiptSha256: Uint8Array.from(receiptSha256),
      };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFindExecutionLeaseCompletion(
  database: Database,
  executionLeaseUid: string,
): {
    readonly request: CompleteExecutionLeaseRequest;
    readonly response: CompleteExecutionLeaseResponse;
  } | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = database.query(
      `SELECT idempotency_key, request_sha256, request, response,
              committed_space_ledger_seq, completed_at
       FROM execution_lease_completions WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      idempotency_key: string;
      request_sha256: SQLiteBlob;
      request: SQLiteBlob;
      response: SQLiteBlob;
      committed_space_ledger_seq: SQLiteBlob;
      completed_at: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    const request = decodeStoredCanonical(
      CompleteExecutionLeaseRequestSchema,
      row.request,
      "stored CompleteExecutionLeaseRequest is invalid");
    const response = decodeStoredCanonical(
      CompleteExecutionLeaseResponseSchema,
      row.response,
      "stored CompleteExecutionLeaseResponse is invalid");
    const completedAt = decodeStoredCanonical(
      TimestampSchema,
      row.completed_at,
      "stored ExecutionLease completion time is invalid");
    const completion = request.agentTurn;
    const usage = request.finalLeaseCumulativeUsage;
    const committedSequence = decodeSequence(row.committed_space_ledger_seq);
    const leaseRow = database.query(
      `SELECT state, result_sha256 FROM execution_leases
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      state: number;
      result_sha256: SQLiteBlob | null;
    } | null;
    const expectedRequestSha256 = createHash("sha256").update(row.request).digest();
    const expectedResultSha256 = completion === undefined
      ? undefined
      : createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnCompletionSchema, completion))
        .digest();
    if (
      response.lease === undefined ||
      response.turn === undefined ||
      response.agentSession === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "stored ExecutionLease completion is inconsistent");
    }
    let expectedTurnUsage = usage;
    if (response.lease.authority?.obligations?.reportUsage === true) {
      const terminalAttributionRow = database.query(
        `SELECT message FROM usage_attribution_revisions
         WHERE turn_uid = ? AND execution_lease_uid = ?
         ORDER BY revision_count DESC LIMIT 1`).get(
        response.turn.turnUid,
        response.lease.executionLeaseUid) as { message: SQLiteBlob } | null;
      if (terminalAttributionRow === null) {
        throw new DurableLedgerInvariantError(
          "stored ExecutionLease completion lost terminal usage attribution");
      }
      const terminalAttribution = decodeStoredCanonical(
        UsageAttributionRevisionSchema,
        terminalAttributionRow.message,
        "stored terminal UsageAttributionRevision is invalid");
      validateUsageAttributionForAccounting(terminalAttribution);
      if (
        !terminalAttribution.terminal ||
        !usageAttributionMatchesExecution(
          terminalAttribution,
          response.lease,
          response.agentSession,
          response.turn) ||
        terminalAttribution.cumulativeUsage === undefined ||
        terminalAttribution.accountedAt === undefined ||
        !equals(TimestampSchema, terminalAttribution.accountedAt, completedAt)
      ) {
        throw new DurableLedgerInvariantError(
          "stored ExecutionLease terminal usage attribution is inconsistent");
      }
      if (turnUsageHasNonzeroValue(terminalAttribution.cumulativeUsage)) {
        const priorRow = database.query(
          `SELECT message FROM usage_attribution_revisions
           WHERE turn_uid = ? AND revision_count = ?`).get(
          terminalAttribution.turnUid,
          terminalAttribution.usageRevisionCount - 1) as { message: SQLiteBlob } | null;
        const prior = priorRow === null
          ? undefined
          : decodeStoredCanonical(
            UsageAttributionRevisionSchema,
            priorRow.message,
            "stored preterminal UsageAttributionRevision is invalid");
        if (
          prior === undefined ||
          prior.terminal ||
          prior.executionLeaseUid !== executionLeaseUid ||
          prior.cumulativeUsage === undefined ||
          !equals(
            TurnUsageSchema,
            prior.cumulativeUsage,
            terminalAttribution.cumulativeUsage) ||
          terminalAttribution.sourceEvidenceSha256?.byteLength !== 32 ||
          !bytesEqual(
            prior.sourceEvidenceSha256 ?? new Uint8Array(),
            terminalAttribution.sourceEvidenceSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "stored ExecutionLease terminal usage lost structured evidence");
        }
      }
      expectedTurnUsage = terminalAttribution.cumulativeUsage;
    }
    if (
      request.executionLeaseUid !== executionLeaseUid ||
      request.idempotencyKey !== row.idempotency_key ||
      !bytesEqual(row.request_sha256, expectedRequestSha256) ||
      completion === undefined ||
      usage === undefined ||
      expectedResultSha256 === undefined ||
      !bytesEqual(request.resultSha256, expectedResultSha256) ||
      leaseRow === null ||
      leaseRow.state !== ExecutionLeaseState.COMPLETED ||
      leaseRow.result_sha256 === null ||
      !bytesEqual(leaseRow.result_sha256, request.resultSha256) ||
      response.state !== ExecutionLeaseState.COMPLETED ||
      response.lease.executionLeaseUid !== executionLeaseUid ||
      response.turn.turnUid !== response.lease.turnUid ||
      response.turn.status !== completion.terminalStatus ||
      response.turn.parts.length !== completion.finalParts.length ||
      response.turn.parts.some((part, index) =>
        !equals(ContentPartSchema, part, completion.finalParts[index]!)
      ) ||
      !optionalMessageEquals(ErrorSchema, response.turn.error, completion.error) ||
      !optionalMessageEquals(
        TurnUsageSchema,
        response.turn.usage,
        expectedTurnUsage) ||
      response.agentSession.agentSessionUid !== response.lease.agentSessionUid ||
      response.committedSpaceLedgerSeq !== committedSequence ||
      committedSequence === 0n ||
      response.turn.completedAt === undefined ||
      !equals(TimestampSchema, response.turn.completedAt, completedAt) ||
      response.agentSession.updatedAt === undefined ||
      !equals(TimestampSchema, response.agentSession.updatedAt, completedAt)
    ) {
      throw new DurableLedgerInvariantError(
        "stored ExecutionLease completion is inconsistent");
    }
    return { request, response };
  }

export function ledgerBeginBundleImportUploadIdempotent(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  input: DurableBundleImportUpload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    validateTransfer(input.transfer, TransferDirection.UPLOAD);
    requireStageableTransfer(input.transfer);
    requireUID(input.principalUid, "transfer principal_uid");
    requireUID(input.initiatingSessionUid, "Bundle initiating session_uid");
    if (
      (input.plaintextConfirmationDigest === undefined) !==
        (input.plaintextConfirmationRequestDigest === undefined) ||
      (input.plaintextConfirmationDigest !== undefined &&
        (input.plaintextConfirmationDigest.length !== 32 ||
         input.plaintextConfirmationRequestDigest!.length !== 32))
    ) {
      throw new DurableLedgerInvariantError("Bundle confirmation and request digests must be paired 32-byte values");
    }
    const staging = requireBundleStaging(bundleStaging);
    const transaction = database.transaction(() => {
      const replay = transferIdempotency(database, idempotency, ImportSpaceResponseSchema);
      if (replay !== undefined) return { transfer: replay, replayed: true };
      if (
        !staging.exists(input.stageRef) || staging.isSealed(input.stageRef) ||
        staging.size(input.stageRef) !== 0n
      ) {
        throw new DurableLedgerInvariantError("Bundle import stage must exist and be empty");
      }
      insertTransfer(database, clock, input.transfer, input.principalUid, {
        kind: "bundle_import",
        stageRef: input.stageRef,
        initiatingSessionUid: input.initiatingSessionUid,
        initiatingOrigin: input.initiatingOrigin,
        ...(input.plaintextConfirmationDigest === undefined
          ? {}
          : {
            plaintextConfirmationDigest: input.plaintextConfirmationDigest,
            plaintextConfirmationRequestDigest: input.plaintextConfirmationRequestDigest!,
          }),
      });
      insertIdempotencyResult(database, 
        idempotency,
        ImportSpaceResponseSchema.typeName,
        toBinary(ImportSpaceResponseSchema, create(ImportSpaceResponseSchema, { transfer: input.transfer })));
      return { transfer: clone(TransferSchema, input.transfer), replayed: false };
    });
    try {
      const result = transaction.immediate();
      if (result.replayed && !isBundleStageOwned(database, input.stageRef)) {
        staging.destroy(input.stageRef);
      }
      return result;
    } catch (error) {
      if (!isBundleStageOwned(database, input.stageRef)) {
        staging.destroy(input.stageRef);
      }
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerBeginBundleExportDownloadIdempotent(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  input: DurableBundleExportDownload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    validateTransfer(input.transfer, TransferDirection.DOWNLOAD);
    requireStageableTransfer(input.transfer);
    requireUID(input.principalUid, "transfer principal_uid");
    const staging = requireBundleStaging(bundleStaging);
    const transaction = database.transaction(() => {
      const replay = transferIdempotency(database, idempotency, ExportSpaceResponseSchema);
      if (replay !== undefined) return { transfer: replay, replayed: true };
      if (
        !staging.exists(input.stageRef) ||
        staging.size(input.stageRef) !== input.transfer.sizeBytes
      ) throw new DurableLedgerInvariantError("Bundle export stage does not match Transfer size");
      staging.seal(input.stageRef, input.transfer.sizeBytes, input.transfer.contentSha256);
      requireLiveSpace(database, input.spaceUid);
      insertTransfer(database, clock, input.transfer, input.principalUid, {
        kind: "bundle_export",
        spaceUid: input.spaceUid,
        stageRef: input.stageRef,
      });
      insertIdempotencyResult(database, 
        idempotency,
        ExportSpaceResponseSchema.typeName,
        toBinary(ExportSpaceResponseSchema, create(ExportSpaceResponseSchema, { transfer: input.transfer })));
      return { transfer: clone(TransferSchema, input.transfer), replayed: false };
    });
    try {
      const result = transaction.immediate();
      if (result.replayed && !isBundleStageOwned(database, input.stageRef)) {
        staging.destroy(input.stageRef);
      }
      return result;
    } catch (error) {
      if (!isBundleStageOwned(database, input.stageRef)) {
        staging.destroy(input.stageRef);
      }
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerReplayBundleExport(
  database: Database,
  idempotency: DurableIdempotencyKey,
): Transfer | undefined {
    const transaction = database.transaction(() => {
      const replay = transferIdempotency(database, idempotency, ExportSpaceResponseSchema);
      return replay === undefined ? undefined : clone(TransferSchema, replay);
    });
    try {
      return transaction.deferred();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerPreflightBundleImportCommit(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): DurableBundleImportCommitPreflight {
    materializeTransferExpiry(database, bundleStaging, transferUid, principalUid, at);
    const transaction = database.transaction((): DurableBundleImportCommitPreflight => {
      const existing = idempotencyRow(database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing, idempotency, CommitTransferResponseSchema.typeName);
        const response = fromBinary(CommitTransferResponseSchema, existing.result);
        return {
          replayed: true,
          transfer: clone(
            TransferSchema,
            requireMessage(response.transfer, "CommitTransferResponse.transfer")),
        };
      }
      const row = ownedTransfer(database, bundleStaging, transferUid, principalUid, at, false);
      if (row.domainKind !== "bundle_import" || row.transfer.direction !== TransferDirection.UPLOAD) {
        throw new DurableLedgerInvariantError("Transfer is not a Bundle import upload");
      }
      if (row.transfer.state !== TransferState.OPEN) {
        throw new DurableLedgerInvariantError("Bundle import Transfer is not open");
      }
      if (row.transfer.committedChunkCount !== row.transfer.chunkCount) {
        throw new DurableLedgerInvariantError(
          `Transfer is incomplete at committed_chunk_count ${row.transfer.committedChunkCount}`);
      }
      return {
        replayed: false,
        context: {
          transfer: clone(TransferSchema, row.transfer),
          stageRef: requireText(row.stageRef, "Bundle import stage_ref"),
          initiatingSessionUid: requireText(
            row.initiatingSessionUid,
            "Bundle import initiating_session_uid"),
          initiatingOrigin: row.initiatingOrigin ?? "non-loopback",
          ...(row.plaintextConfirmationDigest === null ? {} : {
            plaintextConfirmationDigest: new Uint8Array(row.plaintextConfirmationDigest),
            plaintextConfirmationRequestDigest: new Uint8Array(
              row.plaintextConfirmationRequestDigest!),
          }),
        },
      };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerSweepBundleStages(
  database: Database,
  bundleStaging: BundleStagingStore | undefined,
  clock: () => Date,
  at: Date = clock(),
): readonly string[] {
    const staging = requireBundleStaging(bundleStaging);
    const transaction = database.transaction(() => {
      const rows = database.query(
        "SELECT message, stage_ref FROM transfers WHERE stage_ref IS NOT NULL").all() as Array<{ message: SQLiteBlob; stage_ref: string }>;
      const live = new Set<string>();
      for (const row of rows) {
        const transfer = fromBinary(TransferSchema, row.message);
        const expiresAt = timestampDate(transfer.expiresAt, "Transfer.expires_at");
        if (
          expiresAt.getTime() > at.getTime() &&
          (transfer.state === TransferState.OPEN ||
            (transfer.direction === TransferDirection.DOWNLOAD && transfer.state === TransferState.COMPLETE))
        ) live.add(row.stage_ref);
      }
      return staging.sweep(live);
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }
