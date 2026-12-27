import {
  Database,
} from "bun:sqlite";
import type {
  Dispatch,
  ReadCursor,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  BeginPttResponse,
  CommitPttResponse,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceCall,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
  MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  BindAgentSessionProviderResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";


import {
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  principalAuthorizationChangeDigestSha256,
  type PrincipalAuthorizationChange,
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  type BundleStagingStore,
} from "./bundle-staging.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  ProviderTerminalEvidenceValidatorRegistry,
} from "./provider-terminal-evidence.ts";
import {
  type VerifiedRecoverySuccessorTeardown,
} from "./native-host-worker-relay.ts";
import {
  type RecoverySuccessorCancellationRequestFields,
  type RecoverySuccessorCleanupProof,
} from "./recovery-successor-cleanup-proof.ts";
import {
  type AutonomyLeaseAuthorityResolver,
} from "./autonomy-lease-authority.ts";
import {
  PrincipalAuthorizationMirrorRow,
  bytesEqual,
  decodeStoredCanonical,
  normalizeSQLiteError,
  principalAuthorizationChangeFromMirrorRow,
  requireTypedUID,
  samePrincipalAuthorizationChange,
  validatePrincipalAuthorizationChangeInput,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import type {
  lgcCtx,
} from "./durable-ledger-ctx.ts";
import {
  lgcAdmitParticipant,
  lgcBeginPttIdempotencyResult,
  lgcBeginPttIdempotent,
  lgcCancelRecoverySuccessorWithProofInsideTransaction,
  lgcCommitPttIdempotencyResult,
  lgcConfirmRecoverySuccessorPendingGenerationTeardown,
  lgcConversationAt,
  lgcFindAccountingCapSiblingSuspension,
  lgcFindAgentSession,
  lgcFindAgentSessionProviderBinding,
  lgcFindParticipant,
  lgcFindRecoverySuccessorCleanupProof,
  lgcFindRecoverySuccessorPendingGenerationTeardown,
  lgcIntegrityCheck,
  lgcJournalMode,
  lgcLastSequence,
  lgcListAccountingCapSiblingSuspensionsForTrigger,
  lgcListParticipants,
  lgcListPendingAccountingCapSiblingSuspensions,
  lgcListPendingRecoverySuccessorGenerationTeardowns,
  lgcListReadCursors,
  lgcNextAuthorityExpiryDeadline,
  lgcPrincipalAuthorizationMirrorHead,
  lgcRecordRecoverySuccessorCleanupProof,
  lgcReplay,
  lgcReplayAcceptedSubscriptionPage,
  lgcReplayPage,
  lgcSnapshot,
  lgcStreamBoundary,
  lgcSuspendAccountingCapSiblingsInsideTransaction,
  lgcTrustedNow,
  lgcValidateAccountingCapSiblingSuspensionsInsideTransaction,
  lgcValidateMaterializedExecutionContext,
  lgcValidatePrincipalAuthorizationMirrorInsideTransaction,
} from "./durable-ledger-ctx.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type { AccountingCapSuspensionInput } from "./dlctx-accounting-cap-suspension.ts";
import type {
  AccountingCapSiblingSuspension,
  AskStorageLimits,
  BudgetAdmissionRuntimePolicy,
  BudgetStorageLimits,
  DurableAuthorityExpiryDeadline,
  DurableConversationProjection,
  DurableGrantEvaluatorAuthority,
  DurableGrantPromptPolicy,
  DurableAutonomyApprovalPolicy,
  DurableWorkDispatchAuthorityPolicy,
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  DurableSpaceSnapshot,
  DurableStreamBoundary,
  IdempotentBeginPttResult,
  RecoverySuccessorCancellationResult,
  RecoverySuccessorPendingGenerationTeardown,
  VoiceStorageLimits,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import type { HostUsagePricingCatalog } from "./host-usage-pricing.ts";
import type { DurableLedgerDiagnosticSink } from "./durable-ledger-diagnostics.ts";

export interface lg3Ctx {
  readonly askStorageLimits: AskStorageLimits;
  readonly autonomyHostUid: string | undefined;
  readonly autonomyLeaseAuthorityResolver: | AutonomyLeaseAuthorityResolver
    | undefined;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly budgetAdmissionRuntimePolicy: | BudgetAdmissionRuntimePolicy
    | undefined;
  readonly budgetStorageLimits: BudgetStorageLimits;
  readonly bundleStaging: BundleStagingStore | undefined;
  readonly clock: () => Date;
  readonly database: Database;
  readonly grantAuditEventMaxFrameBytes: number | undefined;
  readonly grantEvaluatorAuthority: | DurableGrantEvaluatorAuthority
    | undefined;
  readonly grantPromptPolicy: DurableGrantPromptPolicy | undefined;
  readonly providerTerminalEvidenceValidators: ProviderTerminalEvidenceValidatorRegistry;
  readonly requiredParticipants: readonly Participant[];
  readonly voiceStorageLimits: VoiceStorageLimits;
  readonly workStorageLimits: WorkStorageLimits;
  readonly workDispatchAuthorityPolicy: DurableWorkDispatchAuthorityPolicy | undefined;
  readonly workDispatchAuthorityPolicyRevisionSha256: Uint8Array | undefined;
  readonly autonomyAuthorityUid: ((prefix: "aut" | "grt") => string) | undefined;
  readonly autonomyApprovalPolicy: DurableAutonomyApprovalPolicy | undefined;
  readonly usagePricingCatalog: HostUsagePricingCatalog | undefined;
  readonly diagnosticSink: DurableLedgerDiagnosticSink | undefined;
  readonly hostGeneration: bigint;
  get ctxCache(): lgcCtx | undefined;
  set ctxCache(v: lgcCtx | undefined);
  get principalAuthorizationReadyHead(): PrincipalAuthorizationHead | undefined;
  set principalAuthorizationReadyHead(v: PrincipalAuthorizationHead | undefined);
}

export function lg3CtxValue(
  ctx: lg3Ctx,

): lgcCtx {
    return (ctx.ctxCache ??= {
      askStorageLimits: ctx.askStorageLimits,
      autonomyHostUid: ctx.autonomyHostUid,
      autonomyLeaseAuthorityResolver: ctx.autonomyLeaseAuthorityResolver,
      boardEventMaxFrameBytes: ctx.boardEventMaxFrameBytes,
      budgetAdmissionRuntimePolicy: ctx.budgetAdmissionRuntimePolicy,
      budgetStorageLimits: ctx.budgetStorageLimits,
      bundleStaging: ctx.bundleStaging,
      clock: ctx.clock,
      database: ctx.database,
      grantAuditEventMaxFrameBytes: ctx.grantAuditEventMaxFrameBytes,
      grantEvaluatorAuthority: ctx.grantEvaluatorAuthority,
      grantPromptPolicy: ctx.grantPromptPolicy,
      providerTerminalEvidenceValidators: ctx.providerTerminalEvidenceValidators,
      requiredParticipants: ctx.requiredParticipants,
      voiceStorageLimits: ctx.voiceStorageLimits,
      workStorageLimits: ctx.workStorageLimits,
    });
  }

export function lg3TrustedNow(
  ctx: lg3Ctx,

): Date {
    return lgcTrustedNow(lg3CtxValue(ctx));
  }

export function lg3PrincipalAuthorizationMirrorHead(
  ctx: lg3Ctx,

): PrincipalAuthorizationHead | undefined {
    return lgcPrincipalAuthorizationMirrorHead(lg3CtxValue(ctx));
  }

export function lg3InvalidatePrincipalAuthorizationReadiness(
  ctx: lg3Ctx,

): void {
    ctx.principalAuthorizationReadyHead = undefined;
  }

export function lg3ActivatePrincipalAuthorizationMirror(
  ctx: lg3Ctx,
  sourceHead: PrincipalAuthorizationHead,
): void {
    ctx.principalAuthorizationReadyHead = undefined;
    const transaction = ctx.database.transaction(() => {
      const mirrorHead = lg3PrincipalAuthorizationMirrorHead(ctx);
      if (
        mirrorHead === undefined ||
        mirrorHead.hostUid !== sourceHead.hostUid ||
        mirrorHead.lastSeq !== sourceHead.lastSeq ||
        !bytesEqual(
          mirrorHead.lastDigestSha256,
          sourceHead.lastDigestSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror is not synchronized to its source");
      }
      const owners = ctx.database.query(
        `SELECT principal_uid
         FROM principal_authorization_mirror_changes AS candidate
         WHERE local_owner = 1 AND disabled_at_ms IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM principal_authorization_mirror_changes AS later
             WHERE later.principal_uid = candidate.principal_uid
               AND later.seq > candidate.seq
           )
         ORDER BY principal_uid`).all() as Array<{ principal_uid: string }>;
      if (
        owners.length !== 1 ||
        (
          ctx.grantEvaluatorAuthority !== undefined &&
          owners[0]!.principal_uid !==
            ctx.grantEvaluatorAuthority.localOwnerPrincipalUid
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror owner is inconsistent");
      }
    });
    try {
      transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
    ctx.principalAuthorizationReadyHead = {
      hostUid: sourceHead.hostUid,
      lastSeq: sourceHead.lastSeq,
      lastDigestSha256: new Uint8Array(sourceHead.lastDigestSha256),
    };
  }

export function lg3PrincipalAuthorizationReady(
  ctx: lg3Ctx,

): boolean {
    const readyHead = ctx.principalAuthorizationReadyHead;
    const durableHead = lg3PrincipalAuthorizationMirrorHead(ctx);
    return readyHead !== undefined &&
      durableHead !== undefined &&
      readyHead.hostUid === durableHead.hostUid &&
      readyHead.lastSeq === durableHead.lastSeq &&
      bytesEqual(
        readyHead.lastDigestSha256,
        durableHead.lastDigestSha256);
  }

export function lg3ApplyPrincipalAuthorizationChanges(
  ctx: lg3Ctx,
  changes: readonly PrincipalAuthorizationChange[],
): PrincipalAuthorizationHead | undefined {
    ctx.principalAuthorizationReadyHead = undefined;
    if (changes.length === 0) return lg3PrincipalAuthorizationMirrorHead(ctx);
    const transaction = ctx.database.transaction(() => {
      let head = lg3PrincipalAuthorizationMirrorHead(ctx);
      for (const change of changes) {
        validatePrincipalAuthorizationChangeInput(change);
        if (head !== undefined && change.seq <= head.lastSeq) {
          const storedRow = ctx.database.query(
            `SELECT seq, host_uid, principal_uid, principal_message, local_owner,
                    disabled_at_ms, kind, previous_digest_sha256, row_digest_sha256,
                    committed_at_ms
             FROM principal_authorization_mirror_changes WHERE seq = ?`).get(change.seq) as PrincipalAuthorizationMirrorRow | null;
          if (storedRow === null) {
            throw new DurableLedgerInvariantError(
              "Principal authorization replay row is missing");
          }
          const storedPrincipal = decodeStoredCanonical(
            PrincipalSchema,
            storedRow.principal_message,
            "stored Principal authorization mirror is invalid");
          if (
            !samePrincipalAuthorizationChange(
              principalAuthorizationChangeFromMirrorRow(
                storedRow,
                storedPrincipal),
              change)
          ) {
            throw new DurableLedgerInvariantError(
              "Principal authorization replay conflicts with durable history");
          }
          continue;
        }
        const expectedSeq = (head?.lastSeq ?? 0) + 1;
        const expectedPrevious = head?.lastDigestSha256 ?? new Uint8Array(32);
        if (
          change.seq !== expectedSeq ||
          (head !== undefined && change.hostUid !== head.hostUid) ||
          !bytesEqual(change.previousDigestSha256, expectedPrevious)
        ) {
          throw new DurableLedgerInvariantError(
            "Principal authorization source batch is not contiguous");
        }
        const expectedDigest = principalAuthorizationChangeDigestSha256(change);
        if (!bytesEqual(change.rowDigestSha256, expectedDigest)) {
          throw new DurableLedgerInvariantError(
            "Principal authorization source digest is invalid");
        }
        const previous = ctx.database.query(
          `SELECT local_owner, disabled_at_ms
           FROM principal_authorization_mirror_changes
           WHERE principal_uid = ?
           ORDER BY seq DESC LIMIT 1`).get(change.principalUid) as {
          local_owner: number;
          disabled_at_ms: number | null;
        } | null;
        if (change.kind === "created") {
          if (previous !== null) {
            throw new DurableLedgerInvariantError(
              "Principal authorization source recreates a Principal");
          }
        } else {
          if (
            previous === null ||
            previous.disabled_at_ms !== null ||
            previous.local_owner !== 0
          ) {
            throw new DurableLedgerInvariantError(
              "Principal authorization source disable transition is invalid");
          }
        }
        const principalBytes = canonicalProtoBytes(
          PrincipalSchema,
          change.principal);
        ctx.database.query(
          `INSERT INTO principal_authorization_mirror_changes(
             seq, host_uid, principal_uid, principal_message, local_owner,
             disabled_at_ms, kind, previous_digest_sha256, row_digest_sha256,
             committed_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          change.seq,
          change.hostUid,
          change.principalUid,
          principalBytes,
          change.localOwner ? 1 : 0,
          change.disabledAt?.getTime() ?? null,
          change.kind,
          change.previousDigestSha256,
          change.rowDigestSha256,
          change.committedAt.getTime());
        if (head === undefined) {
          ctx.database.query(
            `INSERT INTO principal_authorization_mirror_head(
               singleton, host_uid, last_seq, last_digest_sha256
             ) VALUES (1, ?, ?, ?)`).run(change.hostUid, change.seq, change.rowDigestSha256);
        } else {
          ctx.database.query(
            `UPDATE principal_authorization_mirror_head
             SET last_seq = ?, last_digest_sha256 = ?
             WHERE singleton = 1`).run(change.seq, change.rowDigestSha256);
        }
        head = {
          hostUid: change.hostUid,
          lastSeq: change.seq,
          lastDigestSha256: new Uint8Array(change.rowDigestSha256),
        };
      }
      return head;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lg3PrincipalAuthorizationSnapshot(
  ctx: lg3Ctx,
  principalUid: string,
): DurablePrincipalAuthorizationSnapshot {
    requireTypedUID(
      principalUid,
      "pri",
      "Principal authorization principal_uid");
    const transaction = ctx.database.transaction(() => {
      if (!lg3PrincipalAuthorizationReady(ctx)) {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror is not ready");
      }
      const row = ctx.database.query(
        `SELECT seq, principal_message, row_digest_sha256
         FROM principal_authorization_mirror_changes
         WHERE principal_uid = ?
         ORDER BY seq DESC LIMIT 1`).get(principalUid) as {
        seq: number;
        principal_message: SQLiteBlob;
        row_digest_sha256: SQLiteBlob;
      } | null;
      if (row === null) {
        throw new DurableLedgerInvariantError(
          "Principal is absent from the authorization mirror");
      }
      return {
        principal: decodeStoredCanonical(
          PrincipalSchema,
          row.principal_message,
          "stored Principal authorization mirror is invalid"),
        sourceSeq: row.seq,
        sourceDigestSha256: new Uint8Array(row.row_digest_sha256),
      };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(
  ctx: lg3Ctx,

): PrincipalAuthorizationHead {
    const readyHead = ctx.principalAuthorizationReadyHead;
    const durableHead = lg3PrincipalAuthorizationMirrorHead(ctx);
    if (
      readyHead === undefined ||
      durableHead === undefined ||
      readyHead.hostUid !== durableHead.hostUid ||
      readyHead.lastSeq !== durableHead.lastSeq ||
      !bytesEqual(
        readyHead.lastDigestSha256,
        durableHead.lastDigestSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "Principal authorization mirror is not ready");
    }
    return readyHead;
  }

export function lg3ValidatePrincipalAuthorizationMirrorInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidatePrincipalAuthorizationMirrorInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3JournalMode(
  ctx: lg3Ctx,

): string {
    return lgcJournalMode(lg3CtxValue(ctx));
  }

export function lg3IntegrityCheck(
  ctx: lg3Ctx,

): string {
    return lgcIntegrityCheck(lg3CtxValue(ctx));
  }

export function lg3BeginPttIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): BeginPttResponse | undefined {
    return lgcBeginPttIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3CommitPttIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): CommitPttResponse | undefined {
    return lgcCommitPttIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3BeginPttIdempotent(
  ctx: lg3Ctx,
  call: VoiceCall,
  response: BeginPttResponse,
  idempotency: DurableIdempotencyKey,
): IdempotentBeginPttResult {
    return lgcBeginPttIdempotent(lg3CtxValue(ctx), call, response, idempotency);
  }

export function lg3AdmitParticipant(
  ctx: lg3Ctx,
  spaceUid: string,
  participant: Participant,
): void {
    return lgcAdmitParticipant(lg3CtxValue(ctx), spaceUid, participant);
  }

export function lg3FindAgentSessionProviderBinding(
  ctx: lg3Ctx,
  agentSessionUid: string,
): BindAgentSessionProviderResponse | undefined {
    return lgcFindAgentSessionProviderBinding(lg3CtxValue(ctx), agentSessionUid);
  }

export function lg3RecordRecoverySuccessorCleanupProof(
  ctx: lg3Ctx,
  successorExecutionLeaseUid: string,
  idempotencyKey: string,
): RecoverySuccessorCleanupProof {
    return lgcRecordRecoverySuccessorCleanupProof(lg3CtxValue(ctx), successorExecutionLeaseUid, idempotencyKey);
  }

export function lg3FindRecoverySuccessorCleanupProof(
  ctx: lg3Ctx,
  successorExecutionLeaseUid: string,
): RecoverySuccessorCleanupProof | undefined {
    return lgcFindRecoverySuccessorCleanupProof(lg3CtxValue(ctx), successorExecutionLeaseUid);
  }

export function lg3CancelRecoverySuccessorWithProofInsideTransaction(
  ctx: lg3Ctx,
  request: RecoverySuccessorCancellationRequestFields,
  at: Date,
): RecoverySuccessorCancellationResult {
    return lgcCancelRecoverySuccessorWithProofInsideTransaction(lg3CtxValue(ctx), request, at);
  }

export function lg3FindRecoverySuccessorPendingGenerationTeardown(
  ctx: lg3Ctx,
  successorExecutionLeaseUid: string,
): RecoverySuccessorPendingGenerationTeardown | undefined {
    return lgcFindRecoverySuccessorPendingGenerationTeardown(lg3CtxValue(ctx), successorExecutionLeaseUid);
  }

export function lg3ListPendingRecoverySuccessorGenerationTeardowns(
  ctx: lg3Ctx,

): readonly RecoverySuccessorPendingGenerationTeardown[] {
    return lgcListPendingRecoverySuccessorGenerationTeardowns(lg3CtxValue(ctx));
  }

export function lg3ConfirmRecoverySuccessorPendingGenerationTeardown(
  ctx: lg3Ctx,
  successorExecutionLeaseUid: string,
  teardown: VerifiedRecoverySuccessorTeardown,
  at: Date = ctx.clock(),
): RecoverySuccessorPendingGenerationTeardown {
    return lgcConfirmRecoverySuccessorPendingGenerationTeardown(lg3CtxValue(ctx), successorExecutionLeaseUid, teardown, at);
  }

export function lg3FindAccountingCapSiblingSuspension(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): AccountingCapSiblingSuspension | undefined {
    return lgcFindAccountingCapSiblingSuspension(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ListAccountingCapSiblingSuspensionsForTrigger(
  ctx: lg3Ctx,
  triggerExecutionLeaseUid: string,
  triggerIdempotencyKey: string,
): readonly AccountingCapSiblingSuspension[] {
    return lgcListAccountingCapSiblingSuspensionsForTrigger(lg3CtxValue(ctx), triggerExecutionLeaseUid, triggerIdempotencyKey);
  }

export function lg3ListPendingAccountingCapSiblingSuspensions(
  ctx: lg3Ctx,

): readonly AccountingCapSiblingSuspension[] {
    return lgcListPendingAccountingCapSiblingSuspensions(lg3CtxValue(ctx));
  }

export function lg3FindAgentSession(
  ctx: lg3Ctx,
  agentSessionUid: string,
): AgentSession | undefined {
    return lgcFindAgentSession(lg3CtxValue(ctx), agentSessionUid);
  }

export function lg3LastSequence(
  ctx: lg3Ctx,
  spaceUid: string,
): bigint {
    return lgcLastSequence(lg3CtxValue(ctx), spaceUid);
  }

export function lg3Replay(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence = 1n,
): readonly EventEnvelope[] {
    return lgcReplay(lg3CtxValue(ctx), spaceUid, fromSequence);
  }

export function lg3StreamBoundary(
  ctx: lg3Ctx,
  spaceUid: string,
): DurableStreamBoundary {
    return lgcStreamBoundary(lg3CtxValue(ctx), spaceUid);
  }

export function lg3ReplayPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3ReplayAcceptedSubscriptionPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayAcceptedSubscriptionPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3ListReadCursors(
  ctx: lg3Ctx,
  spaceUid: string,
  threadUid?: string,
): readonly ReadCursor[] {
    return lgcListReadCursors(lg3CtxValue(ctx), spaceUid, threadUid);
  }

export function lg3Snapshot(
  ctx: lg3Ctx,
  spaceUid: string,
): DurableSpaceSnapshot {
    return lgcSnapshot(lg3CtxValue(ctx), spaceUid);
  }

export function lg3FindParticipant(
  ctx: lg3Ctx,
  participantUid: string,
): Participant | undefined {
    return lgcFindParticipant(lg3CtxValue(ctx), participantUid);
  }

export function lg3ListParticipants(
  ctx: lg3Ctx,
  spaceUid: string,
): readonly Participant[] {
    return lgcListParticipants(lg3CtxValue(ctx), spaceUid);
  }

export function lg3NextAuthorityExpiryDeadline(
  ctx: lg3Ctx,

): DurableAuthorityExpiryDeadline | undefined {
    return lgcNextAuthorityExpiryDeadline(lg3CtxValue(ctx));
  }

export function lg3ConversationAt(
  ctx: lg3Ctx,
  spaceUid: string,
  sequence: bigint,
): DurableConversationProjection {
    return lgcConversationAt(lg3CtxValue(ctx), spaceUid, sequence);
  }

export function lg3ValidateMaterializedExecutionContext(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
  dispatch: Dispatch,
  context: MaterializedExecutionContext,
): Uint8Array {
    return lgcValidateMaterializedExecutionContext(lg3CtxValue(ctx), lease, session, dispatch, context);
  }

export function lg3SuspendAccountingCapSiblingsInsideTransaction(
  ctx: lg3Ctx,
  input: AccountingCapSuspensionInput,
): void {
    return lgcSuspendAccountingCapSiblingsInsideTransaction(lg3CtxValue(ctx), input);
  }

export function lg3ValidateAccountingCapSiblingSuspensionsInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateAccountingCapSiblingSuspensionsInsideTransaction(lg3CtxValue(ctx));
  }
