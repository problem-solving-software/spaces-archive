
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Grant,
  SecurityProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ConsumeExecutionLeaseRequest,
  ConsumeExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  ArchiveBudgetRequest,
  ArchiveBudgetResponse,
  BudgetDraft,
  CreateBudgetRequest,
  CreateBudgetResponse,
  PreflightBudgetRequest,
  PreflightBudgetResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";

import {
  BudgetScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  BudgetView,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";

import {
  type NativeWorkerAbsenceReceipt,
  type RecordNativeWorkerAbsenceInput,
} from "./native-worker-absence.ts";
import {
  type VerifiedWorkerGenerationTeardown,
  type VerifiedNativeWorkerAbsence,
} from "./native-host-worker-relay.ts";
import {
  ExecutionLeaseBudgetAdmission,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireTypedUID,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  lgcAllocateExecutionLeaseWorkerGeneration,
  lgcAllocateWorkEffectWorkerGeneration,
  lgcArchiveBudget,
  lgcBeginBoundWorkDispatchCancellationIntent,
  lgcBeginBudgetPreconsumeGenerationTeardown,
  lgcBudgetAdmissionRuntimeAvailable,
  lgcBudgetStorageLimits,
  lgcConfirmBudgetPreconsumeGenerationTeardown,
  lgcConfirmGrantExpiryGenerationTeardown,
  lgcConfirmGrantGenerationTeardown,
  lgcConsumeWorkEffectExecutionLease,
  lgcCreateBudget,
  lgcFindBudget,
  lgcFindBudgetAuthorizationScope,
  lgcFindBudgetAuthorizationScopeAtRevision,
  lgcFindBudgetAuthorizedView,
  lgcFindBudgetConsumedLeaseSupersession,
  lgcFindBudgetPreconsumeGenerationTeardown,
  lgcFindExecutionLeaseWorkerGeneration,
  lgcFindExecutionLeaseWorkerGenerationSeal,
  lgcFindGrant,
  lgcFindGrantAuthorizationScope,
  lgcFindGrantExpiryGenerationTeardown,
  lgcFindGrantGenerationTeardown,
  lgcFindLiveWorkEffectLeaseForAttempt,
  lgcFindNativeWorkerAbsenceReceipt,
  lgcFindWorkAttempt,
  lgcFindWorkEffectLease,
  lgcFindWorkItem,
  lgcGrantAuditEventMaxFrameBytes,
  lgcGrantSecurityProfile,
  lgcListBudgetPage,
  lgcListBudgets,
  lgcListGrantAuditPage,
  lgcListGrantPage,
  lgcListPendingBudgetConsumedLeaseSupersessions,
  lgcListPendingBudgetPreconsumeGenerationTeardowns,
  lgcListPendingGrantExpiryGenerationTeardowns,
  lgcListPendingGrantGenerationTeardowns,
  lgcListWorkAttemptPage,
  lgcListWorkItemPage,
  lgcListWorkSnapshotPage,
  lgcMaxGrantPageSize,
  lgcPreflightBudget,
  lgcRecordNativeWorkerAbsence,
  lgcRecordWorkStartPromptInsideTransaction,
  lgcReplanLiveBudgetReservationsInsideTransaction,
  lgcReplayCreateGrantEnforcement,
  lgcReplayGrantAskAnswerIdempotent,
  lgcValidateBudgetCapReplansInsideTransaction,
  lgcValidateBudgetConsumedLeaseSupersessionsInsideTransaction,
  lgcValidateBudgetScopeTopology,
  lgcValidateExecutionLeaseBudgetAdmission,
  lgcValidateGrantExpiryJournalInsideTransaction,
  lgcValidateGrantRevocationJournalsInsideTransaction,
  lgcValidateWorkOwnershipProjectionInsideTransaction,
  lgcWorkStorageLimits,
} from "./durable-ledger-ctx.ts";
import {
  MAX_UINT64,
} from "./bridge-service-support.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  BudgetAuthorizedView,
  BudgetConsumedLeaseSupersession,
  BudgetConsumedLeaseSupersessionControl,
  BudgetPage,
  BudgetPageQuery,
  BudgetPreconsumeGenerationTeardown,
  BudgetPreconsumeGenerationTeardownReceipt,
  BudgetPreconsumeGenerationTeardownRequest,
  BudgetStorageLimits,
  DurableEligibleManualWorkAttemptOutcome,
  DurableGrantAskAnswerResult,
  DurableGrantCreationOutcome,
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  DurableStreamBoundary,
  DurableWorkActor,
  DurableWorkAttemptPage,
  DurableWorkAttemptPageQuery,
  DurableWorkItemPage,
  DurableWorkItemPageQuery,
  DurableWorkSnapshotPage,
  DurableWorkSnapshotPageQuery,
  ExecutionLeaseWorkerGenerationSeal,
  GrantAuditPage,
  GrantAuditPageQuery,
  GrantExpiryGenerationTeardownReceipt,
  GrantExpiryGenerationTeardownRequest,
  GrantGenerationTeardownReceipt,
  GrantGenerationTeardownRequest,
  GrantPage,
  GrantPageQuery,
  RetiredAgentTurnAskCommit,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";

import {
  lg3CtxValue,
  lg3TrustedNow,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";

export function lg3GrantAuditEventMaxFrameBytes(
  ctx: lg3Ctx,

): number | undefined {
    return lgcGrantAuditEventMaxFrameBytes(lg3CtxValue(ctx));
  }

export function lg3MaxGrantPageSize(
  ctx: lg3Ctx,

): number {
    return lgcMaxGrantPageSize(lg3CtxValue(ctx));
  }

export function lg3GrantSecurityProfile(
  ctx: lg3Ctx,

): SecurityProfile {
    return lgcGrantSecurityProfile(lg3CtxValue(ctx));
  }

export function lg3WorkStorageLimits(
  ctx: lg3Ctx,

): WorkStorageLimits {
    return lgcWorkStorageLimits(lg3CtxValue(ctx));
  }

export function lg3FindWorkEffectLease(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): {
    readonly leaseFrame: Uint8Array;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return lgcFindWorkEffectLease(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3FindLiveWorkEffectLeaseForAttempt(
  ctx: lg3Ctx,
  workAttemptUid: string,
): Uint8Array | undefined {
    return lgcFindLiveWorkEffectLeaseForAttempt(lg3CtxValue(ctx), workAttemptUid);
  }

export function lg3AllocateWorkEffectWorkerGeneration(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): bigint {
    return lgcAllocateWorkEffectWorkerGeneration(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ConsumeWorkEffectExecutionLease(
  ctx: lg3Ctx,
  request: ConsumeExecutionLeaseRequest,
): ConsumeExecutionLeaseResponse {
    return lgcConsumeWorkEffectExecutionLease(lg3CtxValue(ctx), request);
  }

export function lg3BudgetStorageLimits(
  ctx: lg3Ctx,

): BudgetStorageLimits {
    return lgcBudgetStorageLimits(lg3CtxValue(ctx));
  }

export function lg3BudgetAdmissionRuntimeAvailable(
  ctx: lg3Ctx,

): boolean {
    return lgcBudgetAdmissionRuntimeAvailable(lg3CtxValue(ctx));
  }

export function lg3CreateBudget(
  ctx: lg3Ctx,
  budgetUid: string,
  request: CreateBudgetRequest,
  principalUid: string,
): CreateBudgetResponse {
    return lgcCreateBudget(lg3CtxValue(ctx), budgetUid, request, principalUid);
  }

export function lg3ArchiveBudget(
  ctx: lg3Ctx,
  request: ArchiveBudgetRequest,
  principalUid: string,
): ArchiveBudgetResponse {
    return lgcArchiveBudget(lg3CtxValue(ctx), request, principalUid);
  }

export function lg3FindBudget(
  ctx: lg3Ctx,
  budgetUid: string,
  at: Date = lg3TrustedNow(ctx),
): BudgetView | undefined {
    return lgcFindBudget(lg3CtxValue(ctx), budgetUid, at);
  }

export function lg3FindBudgetAuthorizedView(
  ctx: lg3Ctx,
  budgetUid: string,
  at: Date = lg3TrustedNow(ctx),
): BudgetAuthorizedView | undefined {
    return lgcFindBudgetAuthorizedView(lg3CtxValue(ctx), budgetUid, at);
  }

export function lg3FindBudgetAuthorizationScope(
  ctx: lg3Ctx,
  budgetUid: string,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    return lgcFindBudgetAuthorizationScope(lg3CtxValue(ctx), budgetUid);
  }

export function lg3FindBudgetAuthorizationScopeAtRevision(
  ctx: lg3Ctx,
  budgetUid: string,
  revisionCount: number,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    return lgcFindBudgetAuthorizationScopeAtRevision(lg3CtxValue(ctx), budgetUid, revisionCount);
  }

export function lg3ListBudgets(
  ctx: lg3Ctx,
  at: Date = lg3TrustedNow(ctx),
): BudgetView[] {
    return lgcListBudgets(lg3CtxValue(ctx), at);
  }

export function lg3PreflightBudget(
  ctx: lg3Ctx,
  request: PreflightBudgetRequest,
): PreflightBudgetResponse {
    return lgcPreflightBudget(lg3CtxValue(ctx), request);
  }

export function lg3ListBudgetPage(
  ctx: lg3Ctx,
  query: BudgetPageQuery,
): BudgetPage {
    return lgcListBudgetPage(lg3CtxValue(ctx), query);
  }

export function lg3AllocateExecutionLeaseWorkerGeneration(
  ctx: lg3Ctx,
  executionLeaseUid: string,
  at: Date = ctx.clock(),
  installedCodexSeal?: Parameters<typeof lgcAllocateExecutionLeaseWorkerGeneration>[3],
): bigint {
    return lgcAllocateExecutionLeaseWorkerGeneration(lg3CtxValue(ctx), executionLeaseUid, at, installedCodexSeal);
  }

export function lg3FindExecutionLeaseWorkerGeneration(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): bigint | undefined {
    return lgcFindExecutionLeaseWorkerGeneration(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3FindExecutionLeaseWorkerGenerationSeal(
  ctx: lg3Ctx,
  executionLeaseUid: string,
  workerGeneration?: bigint,
): ExecutionLeaseWorkerGenerationSeal | undefined {
    return lgcFindExecutionLeaseWorkerGenerationSeal(lg3CtxValue(ctx), executionLeaseUid, workerGeneration);
  }

export function lg3ListPendingGrantGenerationTeardowns(
  ctx: lg3Ctx,

): readonly GrantGenerationTeardownRequest[] {
    return lgcListPendingGrantGenerationTeardowns(lg3CtxValue(ctx));
  }

export function lg3FindGrantGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): GrantGenerationTeardownRequest | GrantGenerationTeardownReceipt |
    undefined {
    return lgcFindGrantGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ConfirmGrantGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): GrantGenerationTeardownReceipt {
    return lgcConfirmGrantGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid, teardown, at);
  }

export function lg3ListPendingGrantExpiryGenerationTeardowns(
  ctx: lg3Ctx,

): readonly GrantExpiryGenerationTeardownRequest[] {
    return lgcListPendingGrantExpiryGenerationTeardowns(lg3CtxValue(ctx));
  }

export function lg3FindGrantExpiryGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): GrantExpiryGenerationTeardownRequest |
    GrantExpiryGenerationTeardownReceipt | undefined {
    return lgcFindGrantExpiryGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ConfirmGrantExpiryGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): GrantExpiryGenerationTeardownReceipt {
    return lgcConfirmGrantExpiryGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid, teardown, at);
  }

export function lg3BeginBudgetPreconsumeGenerationTeardown(
  ctx: lg3Ctx,
  predecessorExecutionLeaseUid: string,
  idempotencyKey: string,
  at: Date = ctx.clock(),
): BudgetPreconsumeGenerationTeardownRequest {
    return lgcBeginBudgetPreconsumeGenerationTeardown(lg3CtxValue(ctx), predecessorExecutionLeaseUid, idempotencyKey, at);
  }

export function lg3FindBudgetPreconsumeGenerationTeardown(
  ctx: lg3Ctx,
  predecessorExecutionLeaseUid: string,
): BudgetPreconsumeGenerationTeardown | undefined {
    return lgcFindBudgetPreconsumeGenerationTeardown(lg3CtxValue(ctx), predecessorExecutionLeaseUid);
  }

export function lg3ListPendingBudgetPreconsumeGenerationTeardowns(
  ctx: lg3Ctx,

): readonly BudgetPreconsumeGenerationTeardownRequest[] {
    return lgcListPendingBudgetPreconsumeGenerationTeardowns(lg3CtxValue(ctx));
  }

export function lg3ConfirmBudgetPreconsumeGenerationTeardown(
  ctx: lg3Ctx,
  predecessorExecutionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): BudgetPreconsumeGenerationTeardownReceipt {
    return lgcConfirmBudgetPreconsumeGenerationTeardown(lg3CtxValue(ctx), predecessorExecutionLeaseUid, teardown, at);
  }

export function lg3RecordNativeWorkerAbsence(
  ctx: lg3Ctx,
  input: Omit<RecordNativeWorkerAbsenceInput, "absence" | "observedAt"> & {
      readonly absence: VerifiedNativeWorkerAbsence;
    },
): NativeWorkerAbsenceReceipt {
    return lgcRecordNativeWorkerAbsence(lg3CtxValue(ctx), input);
  }

export function lg3FindNativeWorkerAbsenceReceipt(
  ctx: lg3Ctx,
  successorExecutionLeaseUid: string,
): NativeWorkerAbsenceReceipt | undefined {
    return lgcFindNativeWorkerAbsenceReceipt(lg3CtxValue(ctx), successorExecutionLeaseUid);
  }

export function lg3FindBudgetConsumedLeaseSupersession(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): BudgetConsumedLeaseSupersession | undefined {
    return lgcFindBudgetConsumedLeaseSupersession(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ListPendingBudgetConsumedLeaseSupersessions(
  ctx: lg3Ctx,

): readonly BudgetConsumedLeaseSupersession[] {
    return lgcListPendingBudgetConsumedLeaseSupersessions(lg3CtxValue(ctx));
  }

export function lg3BeginBoundWorkDispatchCancellationIntent(
  ctx: lg3Ctx,
  dispatchUid: string,
  actorParticipantUid: string,
  allTargetTurnUids: readonly string[],
): boolean {
    return lgcBeginBoundWorkDispatchCancellationIntent(lg3CtxValue(ctx), dispatchUid, actorParticipantUid, allTargetTurnUids);
  }

export function lg3FindWorkItem(
  ctx: lg3Ctx,
  workItemUid: string,
): WorkItem | undefined {
    return lgcFindWorkItem(lg3CtxValue(ctx), workItemUid);
  }

export function lg3FindWorkAttempt(
  ctx: lg3Ctx,
  workAttemptUid: string,
): WorkAttempt | undefined {
    return lgcFindWorkAttempt(lg3CtxValue(ctx), workAttemptUid);
  }

export function lg3ListWorkItemPage(
  ctx: lg3Ctx,
  query: DurableWorkItemPageQuery,
): DurableWorkItemPage {
    return lgcListWorkItemPage(lg3CtxValue(ctx), query);
  }

export function lg3ListWorkAttemptPage(
  ctx: lg3Ctx,
  query: DurableWorkAttemptPageQuery,
): DurableWorkAttemptPage {
    return lgcListWorkAttemptPage(lg3CtxValue(ctx), query);
  }

export function lg3ListWorkSnapshotPage(
  ctx: lg3Ctx,
  query: DurableWorkSnapshotPageQuery,
): DurableWorkSnapshotPage {
    return lgcListWorkSnapshotPage(lg3CtxValue(ctx), query);
  }

export function lg3GrantAuditStreamBoundary(
  ctx: lg3Ctx,
  hostUid: string,
): DurableStreamBoundary {
    requireTypedUID(hostUid, "host", "Grant audit host_uid");
    const transaction = ctx.database.transaction(() => {
      const lastSequence =
        lg3RequireGrantAuditHostInsideTransaction(ctx, hostUid);
      return {
        lastSequence,
        retentionFloorSequence: lastSequence === 0n ? 0n : 1n,
      };
    });
    return transaction.deferred();
  }

export function lg3ReplayGrantAuditPage(
  ctx: lg3Ctx,
  hostUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    requireTypedUID(hostUid, "host", "Grant audit host_uid");
    if (fromSequence < 1n || fromSequence > MAX_UINT64) {
      throw new DurableLedgerInvariantError(
        "Grant audit resume sequence is outside uint64 event range");
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new DurableLedgerInvariantError(
        "Grant audit replay page limit must be a positive integer");
    }
    if (
      throughSequence !== undefined &&
      (throughSequence < 1n || throughSequence > MAX_UINT64)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit replay boundary is outside uint64 event range");
    }
    const transaction = ctx.database.transaction(() => {
      const lastSequence =
        lg3RequireGrantAuditHostInsideTransaction(ctx, hostUid);
      const through = throughSequence ?? lastSequence;
      if (through < fromSequence || through > lastSequence) return [];
      const rows = ctx.database.query(
        `SELECT envelope FROM grant_audit_records
         WHERE seq >= ? AND seq <= ? ORDER BY seq LIMIT ?`).all(
        encodeSequence(fromSequence),
        encodeSequence(through),
        limit) as Array<{ envelope: SQLiteBlob }>;
      return rows.map(({ envelope }) => {
        const event = decodeStoredCanonical(
          EventEnvelopeSchema,
          envelope,
          "stored Grant audit envelope is invalid");
        if (
          event.stream?.kind !== StreamKind.GRANT_AUDIT ||
          event.stream.scopeUid !== hostUid ||
          event.event.case !== "grantAudit"
        ) {
          throw new DurableLedgerInvariantError(
            "stored Grant audit envelope has the wrong stream");
        }
        return event;
      });
    });
    return transaction.deferred();
  }

export function lg3ListGrantAuditPage(
  ctx: lg3Ctx,
  query: GrantAuditPageQuery,
): GrantAuditPage {
    return lgcListGrantAuditPage(lg3CtxValue(ctx), query);
  }

export function lg3ReplayGrantAskAnswerIdempotent(
  ctx: lg3Ctx,
  request: AnswerAskRequest,
  principalUid: string,
): DurableGrantAskAnswerResult | undefined {
    return lgcReplayGrantAskAnswerIdempotent(lg3CtxValue(ctx), request, principalUid);
  }

export function lg3RequireGrantAuditHostInsideTransaction(
  ctx: lg3Ctx,
  hostUid: string,
): bigint {
    const head = ctx.database.query(
      "SELECT host_uid, last_seq FROM grant_audit_heads WHERE singleton = 1").get() as { host_uid: string; last_seq: SQLiteBlob } | null;
    const identities = [
      ctx.principalAuthorizationReadyHead?.hostUid,
      ctx.autonomyHostUid,
      head?.host_uid,
    ].filter((identity): identity is string => identity !== undefined);
    if (
      identities.length === 0 ||
      identities.some((identity) => identity !== hostUid)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant audit Host identity is unavailable or inconsistent");
    }
    return head === null ? 0n : decodeSequence(head.last_seq);
  }

export function lg3FindGrantAuthorizationScope(
  ctx: lg3Ctx,
  grantUid: string,
): { readonly hostWide: true } | { readonly spaceUid: string } | undefined {
    return lgcFindGrantAuthorizationScope(lg3CtxValue(ctx), grantUid);
  }

export function lg3FindGrant(
  ctx: lg3Ctx,
  grantUid: string,
): Grant | undefined {
    return lgcFindGrant(lg3CtxValue(ctx), grantUid);
  }

export function lg3ListGrantPage(
  ctx: lg3Ctx,
  query: GrantPageQuery,
): GrantPage {
    return lgcListGrantPage(lg3CtxValue(ctx), query);
  }

export function lg3ReplayCreateGrantEnforcement(
  ctx: lg3Ctx,
  request: CreateGrantRequest,
  actor: DurableWorkActor,
): DurableGrantCreationOutcome | undefined {
    return lgcReplayCreateGrantEnforcement(lg3CtxValue(ctx), request, actor);
  }

export function lg3RecordWorkStartPromptInsideTransaction(
  ctx: lg3Ctx,
  input: {
    readonly idempotency: DurableIdempotencyKey;
    readonly requestBytes: Uint8Array;
    readonly workItem: WorkItem;
    readonly actor: DurableWorkActor;
    readonly evaluatedAt: MessageShape<typeof TimestampSchema>;
    readonly at: Date;
    readonly evaluatorRevisionSha256: Uint8Array;
    readonly grantAuditAsOf: bigint;
    readonly grantSetSha256: Uint8Array;
    readonly principalAuthorizationHead: PrincipalAuthorizationHead;
    readonly actorPrincipal: DurablePrincipalAuthorizationSnapshot;
    readonly actorContext: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly actorResponse: MessageShape<typeof EvaluateGrantResponseSchema>;
    readonly execution?: {
      readonly principal: DurablePrincipalAuthorizationSnapshot;
      readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
      readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
    };
    readonly candidateAskUid: string;
    readonly challengeNonce: Uint8Array;
    readonly precedingGrantAuditEnvelopes: readonly EventEnvelope[];
    readonly retry?: {
      readonly actionSha256: Uint8Array;
      readonly evaluationIndex: number;
      readonly actorOnceAuthorizationSha256?: Uint8Array;
    };
  },
): Extract<DurableEligibleManualWorkAttemptOutcome, {
    readonly case: "prompted";
  }> {
    return lgcRecordWorkStartPromptInsideTransaction(lg3CtxValue(ctx), input);
  }

export function lg3ValidateExecutionLeaseBudgetAdmission(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
    return lgcValidateExecutionLeaseBudgetAdmission(lg3CtxValue(ctx), lease, session);
  }

export function lg3ValidateBudgetScopeTopology(
  ctx: lg3Ctx,
  draft: BudgetDraft,
): void {
    return lgcValidateBudgetScopeTopology(lg3CtxValue(ctx), draft);
  }

export function lg3ReplanLiveBudgetReservationsInsideTransaction(
  ctx: lg3Ctx,
  previous: Budget,
  current: Budget,
  changeSeq: Uint8Array,
  replannedAt: MessageShape<typeof TimestampSchema>,
  consumedControls: Map<
      string,
      BudgetConsumedLeaseSupersessionControl
    >,
  resolveConsumedControl:
      | ((executionLeaseUid: string) =>
        BudgetConsumedLeaseSupersessionControl | undefined)
      | undefined,
  retiredAskCommits: RetiredAgentTurnAskCommit[],
): void {
    return lgcReplanLiveBudgetReservationsInsideTransaction(lg3CtxValue(ctx), previous, current, changeSeq, replannedAt, consumedControls, resolveConsumedControl, retiredAskCommits);
  }

export function lg3ValidateBudgetCapReplansInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateBudgetCapReplansInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3ValidateBudgetConsumedLeaseSupersessionsInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateBudgetConsumedLeaseSupersessionsInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3ValidateGrantRevocationJournalsInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateGrantRevocationJournalsInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3ValidateGrantExpiryJournalInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateGrantExpiryJournalInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3ValidateWorkOwnershipProjectionInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateWorkOwnershipProjectionInsideTransaction(lg3CtxValue(ctx));
  }
