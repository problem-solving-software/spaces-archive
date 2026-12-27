import { Database } from "bun:sqlite";
import { clone, create } from "@bufbuild/protobuf";
import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ListGrantAuditResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import { BudgetSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ListWorkAttemptsResponseSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { DurableLedgerRuntime } from "./durable-ledger-runtime.ts";
import { DurableSpaceLedgerIntelligenceDelivery } from "./durable-space-ledger-intelligence-delivery.ts";
import { HostUsagePricingCatalog, type HostUsagePricingCatalogInput } from "./host-usage-pricing.ts";
import { ProviderTerminalEvidenceValidatorRegistry } from "./provider-terminal-evidence.ts";
import { migrate } from "./durable-space-ledger-migrations.ts";
import {
  boardArchiveEndFrameByteLength,
  canonicalGrantPromptPolicy,
  canonicalGrantPromptPolicyBytes,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  normalizeSQLiteError,
  timestamp,
  timestampDate,
  validateAskStorageLimits,
  validateBudgetStorageLimits,
  validateParticipant,
  validateVoiceStorageLimits,
  validateWorkStorageLimits,
} from "./durable-space-ledger-support.ts";
import { protoJsonSuccessResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import {
  canonicalGrantCapabilityRegistry,
  canonicalGrantSecurityProfile,
  grantEvaluatorAuthorityRevisionSha256 as computeGrantEvaluatorAuthorityRevisionSha256,
} from "./grant-evaluator.ts";
import {
  DurableBoardEventFrameCapacityError,
  DurableBudgetCapacityError,
  DurableLedgerInvariantError,
  DurableWorkResponseFrameCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  reconcileRequiredParticipantsInsideTransaction,
  sweepBudgetReservationsInsideTransaction,
  validateAskBudgetOverrideStateInsideTransaction,
  validateBudgetPreconsumeGenerationTeardownsInsideTransaction,
  validateExecutionLeaseGrantProjectionInsideTransaction,
  validateGrantPromptSubstrateInsideTransaction,
  validatePendingAskCapacityInsideTransaction,
  validatePendingAskHostInventoryHistoryInsideTransaction,
  validateWorkStartDenialsInsideTransaction,
  validateWorkStartEligibilityInsideTransaction,
  pinGrantPromptPolicy,
  pinGrantEvaluatorAuthority,
  budgetViewInsideTransaction,
} from "./durable-ledger-ops.ts";
import {
  validateAgentSessionAttentionStatesInsideTransaction,
  validateAskQueryProjectionInsideTransaction,
  validateAskTemporalMembershipsInsideTransaction,
  validateBudgetBindingLifecycleInsideTransaction,
  validateBudgetRevisionProjectionInsideTransaction,
  validateBudgetSnapshotSequencesInsideTransaction,
  validateBudgetThresholdMarkersInsideTransaction,
  validateDispatchAggregateAccountingInsideTransaction,
  validatePendingAskInventoryHistoryInsideTransaction,
  validateStoredBudgetMirrors,
  validateVoiceRouteAskOwnersInsideTransaction,
  validateAutonomyLeaseAuthorityProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type { AutonomyLeaseAuthorityResolver } from "./z-autonomy-lease-authority-group0.ts";
import {
  lg3ValidateAccountingCapSiblingSuspensionsInsideTransaction,
  lg3AuditUsageAccountingProjection,
  lg3IntegrityCheck,
  lg3MaterializeExpiredWireAsksInsideTransaction,
  lg3ValidateAutonomyApprovalProjectionInsideTransaction,
  lg3ValidateBudgetCapReplansInsideTransaction,
  lg3ValidateBudgetConsumedLeaseSupersessionsInsideTransaction,
  lg3ValidateGrantExpiryJournalInsideTransaction,
  lg3ValidateGrantRevocationJournalsInsideTransaction,
  lg3ValidatePrincipalAuthorizationMirrorInsideTransaction,
  lg3ValidateWireAskOwnersInsideTransaction,
  lg3ValidateWorkOwnershipProjectionInsideTransaction,
  lg3ListPendingVoiceRouteAskDeadlines,
} from "./durable-ledger-ops2.ts";
import type {
  AskStorageLimits,
  BudgetAdmissionRuntimePolicy,
  BudgetStorageLimits,
  DurableAutonomyApprovalPolicy,
  DurableGrantEvaluatorAuthority,
  DurableGrantPromptPolicy,
  DurableWorkDispatchAuthorityPolicy,
  VoiceStorageLimits,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import type { BundleStagingStore } from "./bundle-staging.ts";
import type { ProviderTerminalEvidenceValidatorRegistry as ProviderTerminalEvidenceValidatorRegistryType } from "./provider-terminal-evidence.ts";
import type { DurableLedgerDiagnosticSink } from "./durable-ledger-diagnostics.ts";

export interface DurableLedgerOpenOptions {
  readonly bundleStaging?: BundleStagingStore;
  readonly providerTerminalEvidenceValidators?: ProviderTerminalEvidenceValidatorRegistryType;
  readonly usagePricingCatalog?: HostUsagePricingCatalog | HostUsagePricingCatalogInput;
  readonly budgetAdmissionRuntimePolicy?: BudgetAdmissionRuntimePolicy;
  readonly autonomyLeaseAuthorityResolver?: AutonomyLeaseAuthorityResolver;
  readonly autonomyApprovalPolicy?: DurableAutonomyApprovalPolicy;
  readonly autonomyAuthorityUid?: (prefix: "aut" | "grt") => string;
  readonly autonomyHostUid?: string;
  readonly askStorageLimits?: AskStorageLimits;
  readonly budgetStorageLimits?: BudgetStorageLimits;
  readonly workStorageLimits?: WorkStorageLimits;
  readonly voiceStorageLimits?: VoiceStorageLimits;
  readonly boardEventMaxFrameBytes?: number;
  readonly grantAuditEventMaxFrameBytes?: number;
  readonly workDispatchAuthorityPolicy?: DurableWorkDispatchAuthorityPolicy;
  readonly grantEvaluatorAuthority?: DurableGrantEvaluatorAuthority;
  readonly grantPromptPolicy?: DurableGrantPromptPolicy;
  readonly requiredParticipants?: readonly Participant[];
  readonly diagnosticSink?: DurableLedgerDiagnosticSink;
}

export interface DurableLedgerRecoveryHooks {
  readonly runtimeReady: (runtime: DurableLedgerRuntime) => void;
  readonly validateProviderUsageReconciliation: (turnUid: string, revisionCount: number) => void;
  readonly materializeExpiredGrantPrompts: (at: Date) => void;
  readonly validateAgentTurnAskBindings: () => void;
  readonly materializeExpiredBudgetAsks: (at: Date) => void;
  readonly expireVoiceRouteAskIfDue: (askUid: string, at: Date) => unknown;
  readonly reconcileBundleStages: (at: Date) => void;
}

const DURABLE_LEDGER_RECOVERY_OPERATIONS = Object.freeze({
  reconcileRequiredParticipants: reconcileRequiredParticipantsInsideTransaction,
  pinGrantEvaluatorAuthority,
  pinGrantPromptPolicy,
  sweepBudgetReservations: sweepBudgetReservationsInsideTransaction,
  materializeExpiredWireAsks: lg3MaterializeExpiredWireAsksInsideTransaction,
  auditUsageAccountingProjection: lg3AuditUsageAccountingProjection,
  validateProviderUsageReconciliation: (
    database: Database,
    validate: DurableLedgerRecoveryHooks["validateProviderUsageReconciliation"],
  ) => {
    const reconciliations = database
      .query(
        "SELECT turn_uid, revision_count FROM provider_usage_reconciliations ORDER BY turn_uid, revision_count",
      )
      .all() as Array<{ turn_uid: string; revision_count: number }>;
    for (const reconciliation of reconciliations) {
      validate(reconciliation.turn_uid, reconciliation.revision_count);
    }
  },
  validateDispatchAggregateAccounting: validateDispatchAggregateAccountingInsideTransaction,
  validateBudgetSnapshotSequences: validateBudgetSnapshotSequencesInsideTransaction,
  validateAskBudgetOverrideState: validateAskBudgetOverrideStateInsideTransaction,
  validateBudgetThresholdMarkers: validateBudgetThresholdMarkersInsideTransaction,
  validateBudgetBindingLifecycle: validateBudgetBindingLifecycleInsideTransaction,
  validateBudgetCapReplans: lg3ValidateBudgetCapReplansInsideTransaction,
  validateBudgetConsumedLeaseSupersessions:
    lg3ValidateBudgetConsumedLeaseSupersessionsInsideTransaction,
  validateAccountingCapSiblingSuspensions:
    lg3ValidateAccountingCapSiblingSuspensionsInsideTransaction,
  validateBudgetPreconsumeGenerationTeardowns:
    validateBudgetPreconsumeGenerationTeardownsInsideTransaction,
  validateBudgetRevisionProjection: validateBudgetRevisionProjectionInsideTransaction,
  validateExecutionLeaseGrantProjection: validateExecutionLeaseGrantProjectionInsideTransaction,
  validateGrantRevocationJournals: lg3ValidateGrantRevocationJournalsInsideTransaction,
  validateGrantExpiryJournal: lg3ValidateGrantExpiryJournalInsideTransaction,
  validateAutonomyLeaseAuthorityProjection:
    validateAutonomyLeaseAuthorityProjectionInsideTransaction,
  validateAutonomyApprovalProjection: lg3ValidateAutonomyApprovalProjectionInsideTransaction,
  validatePendingAskCapacity: validatePendingAskCapacityInsideTransaction,
  validatePendingAskInventoryHistory: validatePendingAskInventoryHistoryInsideTransaction,
  validatePendingAskHostInventoryHistory: validatePendingAskHostInventoryHistoryInsideTransaction,
  validateAskQueryProjection: validateAskQueryProjectionInsideTransaction,
  validateAskTemporalMemberships: validateAskTemporalMembershipsInsideTransaction,
  validateWireAskOwners: lg3ValidateWireAskOwnersInsideTransaction,
  validateVoiceRouteAskOwners: validateVoiceRouteAskOwnersInsideTransaction,
  validateAgentSessionAttentionStates: validateAgentSessionAttentionStatesInsideTransaction,
  validateWorkOwnershipProjection: lg3ValidateWorkOwnershipProjectionInsideTransaction,
  validatePrincipalAuthorizationMirror:
    lg3ValidatePrincipalAuthorizationMirrorInsideTransaction,
  validateWorkStartEligibility: validateWorkStartEligibilityInsideTransaction,
  validateWorkStartDenials: validateWorkStartDenialsInsideTransaction,
  validateGrantPromptSubstrate: validateGrantPromptSubstrateInsideTransaction,
  decodeStoredCanonical,
  validateStoredBudgetMirrors,
  budgetView: budgetViewInsideTransaction,
});

export interface DurableLedgerBootDependencies {
  readonly openDatabase: (path: string) => Database;
  readonly recoveryOperations: typeof DURABLE_LEDGER_RECOVERY_OPERATIONS;
}

export const DURABLE_LEDGER_BOOT_DEPENDENCIES: DurableLedgerBootDependencies = Object.freeze({
  openDatabase: (path: string) => new Database(path, { create: true, strict: true }),
  recoveryOperations: DURABLE_LEDGER_RECOVERY_OPERATIONS,
});

const DEFAULT_ASK_STORAGE_LIMITS: AskStorageLimits = Object.freeze({
  maxPendingAsksPerSpace: 100,
  maxPendingAsksHostWide: 100,
  maxAskPageSize: 100,
});
const DEFAULT_BUDGET_STORAGE_LIMITS: BudgetStorageLimits = Object.freeze({
  maxBudgetsPerHost: 10_000,
  maxBudgetsPerSpace: 1_000,
  maxWarningThresholdCount: 16,
  maxBudgetPageSize: 1_000,
});
const DEFAULT_WORK_STORAGE_LIMITS: WorkStorageLimits = Object.freeze({
  maxPageSize: 1_000,
  maxWorkItemsPerSpace: 10_000,
  maxActiveAttemptsPerSpace: 1_000,
  maxSchedulesPerSpace: 1_000,
  maxCommandTimeoutMilliseconds: 3_600_000,
  maxVerificationCommands: 16,
  maxCommandResultBytes: 65_536,
  maxMissedRunGraceMilliseconds: 604_800_000,
});
const DEFAULT_VOICE_STORAGE_LIMITS: VoiceStorageLimits = Object.freeze({
  maxCaptureDurationMilliseconds: 120_000,
  maxRawAudioBytes: 8_388_608,
  maxOfflineAudioRetentionMilliseconds: 900_000,
  maxFinalTranscriptBytes: 32_768,
  maxRouteCandidateCount: 8,
  maxSpokenTextScalarCount: 400,
  maxStreamedAudioBytes: 2_097_152,
  maxStreamedAudioDurationMilliseconds: 30_000,
});

export function openDurableLedgerRuntime(
  path: string,
  clock: () => Date,
  options: DurableLedgerOpenOptions,
  recoveryHooks: DurableLedgerRecoveryHooks,
  dependencies: DurableLedgerBootDependencies = DURABLE_LEDGER_BOOT_DEPENDENCIES,
): DurableLedgerRuntime {
  if (path.length === 0) {
    throw new DurableLedgerInvariantError("database path must not be empty");
  }
  const askStorageLimits = validateAskStorageLimits(
    options.askStorageLimits ?? DEFAULT_ASK_STORAGE_LIMITS,
  );
  const budgetStorageLimits = validateBudgetStorageLimits(
    options.budgetStorageLimits ?? DEFAULT_BUDGET_STORAGE_LIMITS,
  );
  const workStorageLimits = validateWorkStorageLimits(
    options.workStorageLimits ?? DEFAULT_WORK_STORAGE_LIMITS,
  );
  const voiceStorageLimits = validateVoiceStorageLimits(
    options.voiceStorageLimits ?? DEFAULT_VOICE_STORAGE_LIMITS,
  );
  const grantPromptPolicy = options.grantPromptPolicy === undefined
    ? undefined
    : canonicalGrantPromptPolicy(options.grantPromptPolicy);
  if (
    options.boardEventMaxFrameBytes !== undefined
    && (!Number.isSafeInteger(options.boardEventMaxFrameBytes) || options.boardEventMaxFrameBytes <= 0)
  ) {
    throw new DurableLedgerInvariantError(
      "Board event max frame bytes must be a positive safe integer",
    );
  }
  if (
    options.boardEventMaxFrameBytes !== undefined
    && boardArchiveEndFrameByteLength() > options.boardEventMaxFrameBytes
  ) {
    throw new DurableBoardEventFrameCapacityError(
      boardArchiveEndFrameByteLength(),
      options.boardEventMaxFrameBytes,
    );
  }
  if (options.boardEventMaxFrameBytes !== undefined) {
    for (const [schema, payload] of [
      [ListWorkItemsResponseSchema, create(ListWorkItemsResponseSchema)],
      [ListWorkAttemptsResponseSchema, create(ListWorkAttemptsResponseSchema)],
      [
        ListWorkSnapshotResponseSchema,
        create(ListWorkSnapshotResponseSchema, { asOfSeq: (1n << 64n) - 1n }),
      ],
    ] as const) {
      const actual = protoJsonSuccessResponseFrameByteLength(schema, payload);
      if (actual > options.boardEventMaxFrameBytes) {
        throw new DurableWorkResponseFrameCapacityError(
          schema.typeName,
          actual,
          options.boardEventMaxFrameBytes,
        );
      }
    }
  }
  if (
    options.grantAuditEventMaxFrameBytes !== undefined
    && (
      !Number.isSafeInteger(options.grantAuditEventMaxFrameBytes)
      || options.grantAuditEventMaxFrameBytes <= 0
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Grant audit event max frame bytes must be a positive safe integer",
    );
  }
  if (options.grantAuditEventMaxFrameBytes !== undefined) {
    const actual = protoJsonSuccessResponseFrameByteLength(
      ListGrantAuditResponseSchema,
      create(ListGrantAuditResponseSchema, { asOfSeq: (1n << 64n) - 1n }),
    );
    if (actual > options.grantAuditEventMaxFrameBytes) {
      throw new DurableLedgerInvariantError(
        `${ListGrantAuditResponseSchema.typeName} requires ${actual} bytes, exceeding the configured ${options.grantAuditEventMaxFrameBytes}-byte Grant response frame limit`,
      );
    }
  }
  const requiredParticipants = options.requiredParticipants ?? [];
  const requiredParticipantUids = new Set<string>();
  for (const participant of requiredParticipants) {
    validateParticipant(participant);
    if (participant.deactivatedAt !== undefined) {
      throw new DurableLedgerInvariantError(
        `required Participant is deactivated: ${participant.participantUid}`,
      );
    }
    if (requiredParticipantUids.has(participant.participantUid)) {
      throw new DurableLedgerInvariantError(
        `required Participant is duplicated: ${participant.participantUid}`,
      );
    }
    requiredParticipantUids.add(participant.participantUid);
  }
  const clonedRequiredParticipants = requiredParticipants.map((participant) =>
    clone(ParticipantSchema, participant)
  );
  const database = dependencies.openDatabase(path);
  const recoveryOperations = dependencies.recoveryOperations;
  const intelligenceDelivery = new DurableSpaceLedgerIntelligenceDelivery(database, options.diagnosticSink);
  const usagePricingCatalog = options.usagePricingCatalog === undefined
    ? undefined
    : options.usagePricingCatalog instanceof HostUsagePricingCatalog
    ? options.usagePricingCatalog
    : new HostUsagePricingCatalog(options.usagePricingCatalog);
  if (
    options.budgetAdmissionRuntimePolicy !== undefined
    && options.budgetAdmissionRuntimePolicy.revisionSha256.byteLength !== 32
  ) {
    throw new DurableLedgerInvariantError(
      "Budget admission policy revision digest must be 32 bytes",
    );
  }
  const grantEvaluatorAuthority = options.grantEvaluatorAuthority === undefined ? undefined : {
    localOwnerPrincipalUid: options.grantEvaluatorAuthority.localOwnerPrincipalUid,
    securityProfile: canonicalGrantSecurityProfile(options.grantEvaluatorAuthority.securityProfile),
    capabilityRegistry: canonicalGrantCapabilityRegistry(options.grantEvaluatorAuthority.capabilityRegistry),
  };
  const grantEvaluatorAuthorityRevisionSha256 = grantEvaluatorAuthority === undefined
    ? undefined
    : computeGrantEvaluatorAuthorityRevisionSha256(grantEvaluatorAuthority);
  if (
    options.workDispatchAuthorityPolicy !== undefined
    && options.workDispatchAuthorityPolicy.revisionSha256.byteLength !== 32
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch authority policy revision digest must be 32 bytes",
    );
  }
  const workDispatchAuthorityPolicyRevisionSha256 =
    options.workDispatchAuthorityPolicy === undefined
      ? undefined
      : new Uint8Array(options.workDispatchAuthorityPolicy.revisionSha256);
  const runtimeOptions = {
    database,
    clock,
    hostGeneration: 0n,
    bundleStaging: options.bundleStaging,
    providerTerminalEvidenceValidators: options.providerTerminalEvidenceValidators
      ?? new ProviderTerminalEvidenceValidatorRegistry(),
    usagePricingCatalog,
    budgetAdmissionRuntimePolicy: options.budgetAdmissionRuntimePolicy,
    autonomyLeaseAuthorityResolver: options.autonomyLeaseAuthorityResolver,
    autonomyApprovalPolicy: options.autonomyApprovalPolicy,
    autonomyAuthorityUid: options.autonomyAuthorityUid,
    autonomyHostUid: options.autonomyHostUid,
    askStorageLimits,
    budgetStorageLimits,
    workStorageLimits,
    voiceStorageLimits,
    boardEventMaxFrameBytes: options.boardEventMaxFrameBytes,
    grantAuditEventMaxFrameBytes: options.grantAuditEventMaxFrameBytes,
    workDispatchAuthorityPolicy: options.workDispatchAuthorityPolicy,
    workDispatchAuthorityPolicyRevisionSha256,
    grantEvaluatorAuthority,
    grantEvaluatorAuthorityRevisionSha256,
    grantPromptPolicy,
    grantPromptPolicyBytes: grantPromptPolicy === undefined
      ? undefined
      : canonicalGrantPromptPolicyBytes(grantPromptPolicy),
    requiredParticipants: clonedRequiredParticipants,
    diagnosticSink: options.diagnosticSink,
    intelligenceDelivery,
  };
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA synchronous = FULL");
    database.exec("PRAGMA busy_timeout = 5000");
    migrate(database, options.boardEventMaxFrameBytes, options.grantAuditEventMaxFrameBytes);
    const hostGeneration = database.transaction(() => {
      const row = database
        .query("SELECT next_generation FROM host_boot_generations WHERE singleton = 1")
        .get() as { next_generation: Uint8Array };
      const generation = decodeSequence(row.next_generation) + 1n;
      database
        .query("UPDATE host_boot_generations SET next_generation = ? WHERE singleton = 1")
        .run(encodeSequence(generation));
      return generation;
    }).immediate();
    const runtime = new DurableLedgerRuntime({ ...runtimeOptions, hostGeneration });
    recoveryHooks.runtimeReady(runtime);
    const integrity = lg3IntegrityCheck(runtime.lg3);
    if (integrity !== "ok") {
      throw new DurableLedgerInvariantError(
        `database integrity check failed: ${integrity}`,
      );
    }
    if ((database.query("PRAGMA foreign_key_check").all() as unknown[]).length !== 0) {
      throw new DurableLedgerInvariantError("database foreign-key check failed");
    }
    database.transaction(() => {
      recoveryOperations.reconcileRequiredParticipants(database, clonedRequiredParticipants);
      recoveryOperations.pinGrantEvaluatorAuthority(
        database,
        grantEvaluatorAuthority,
        grantEvaluatorAuthorityRevisionSha256,
      );
      recoveryOperations.pinGrantPromptPolicy(
        database,
        grantEvaluatorAuthority,
        grantPromptPolicy,
        runtimeOptions.grantPromptPolicyBytes,
      );
      const now = runtime.trustedNow();
      recoveryOperations.sweepBudgetReservations(database, timestamp(now));
      recoveryHooks.materializeExpiredGrantPrompts(now);
      recoveryOperations.materializeExpiredWireAsks(runtime.lg3, now);
      recoveryOperations.auditUsageAccountingProjection(runtime.lg3);
      recoveryOperations.validateProviderUsageReconciliation(
        database,
        recoveryHooks.validateProviderUsageReconciliation,
      );
      recoveryOperations.validateDispatchAggregateAccounting(database);
      recoveryOperations.validateBudgetSnapshotSequences(database);
      recoveryOperations.validateAskBudgetOverrideState(database);
      recoveryOperations.validateBudgetThresholdMarkers(database);
      recoveryOperations.validateBudgetBindingLifecycle(database);
      recoveryOperations.validateBudgetCapReplans(runtime.lg3);
      recoveryOperations.validateBudgetConsumedLeaseSupersessions(runtime.lg3);
      recoveryOperations.validateAccountingCapSiblingSuspensions(runtime.lg3);
      recoveryOperations.validateBudgetPreconsumeGenerationTeardowns(database);
      recoveryOperations.validateBudgetRevisionProjection(database);
      recoveryOperations.validateExecutionLeaseGrantProjection(database);
      recoveryOperations.validateGrantRevocationJournals(runtime.lg3);
      recoveryOperations.validateGrantExpiryJournal(runtime.lg3);
      recoveryOperations.validateAutonomyLeaseAuthorityProjection(database);
      recoveryOperations.validateAutonomyApprovalProjection(runtime.lg3);
      recoveryOperations.validatePendingAskCapacity(database, askStorageLimits);
      recoveryOperations.validatePendingAskInventoryHistory(database);
      recoveryOperations.validatePendingAskHostInventoryHistory(database);
      recoveryOperations.validateAskQueryProjection(database);
      recoveryOperations.validateAskTemporalMemberships(database);
      recoveryOperations.validateWireAskOwners(runtime.lg3);
      recoveryOperations.validateVoiceRouteAskOwners(database);
      recoveryHooks.validateAgentTurnAskBindings();
      recoveryOperations.validateAgentSessionAttentionStates(database);
      recoveryOperations.validateWorkOwnershipProjection(runtime.lg3);
      recoveryOperations.validatePrincipalAuthorizationMirror(runtime.lg3);
      recoveryOperations.validateWorkStartEligibility(
        database,
        grantEvaluatorAuthority,
        grantEvaluatorAuthorityRevisionSha256,
      );
      recoveryOperations.validateWorkStartDenials(
        database,
        grantEvaluatorAuthority,
        grantEvaluatorAuthorityRevisionSha256,
      );
      recoveryOperations.validateGrantPromptSubstrate(
        database,
        options.grantAuditEventMaxFrameBytes,
        grantEvaluatorAuthority,
        grantEvaluatorAuthorityRevisionSha256,
        grantPromptPolicy,
      );
      const budgetCount = (
        database.query("SELECT COUNT(*) AS count FROM budgets").get() as { count: number }
      ).count;
      if (budgetCount > budgetStorageLimits.maxBudgetsPerHost) {
        throw new DurableBudgetCapacityError(
          "max_budgets_per_host",
          budgetStorageLimits.maxBudgetsPerHost,
        );
      }
      const overfullSpace = database
        .query(
          "SELECT space_uid, COUNT(*) AS count FROM budgets WHERE container_kind = 2 GROUP BY space_uid HAVING COUNT(*) > ? ORDER BY space_uid LIMIT 1",
        )
        .get(budgetStorageLimits.maxBudgetsPerSpace) as { space_uid: string } | null;
      if (overfullSpace !== null) {
        throw new DurableBudgetCapacityError(
          "max_budgets_per_space",
          budgetStorageLimits.maxBudgetsPerSpace,
          overfullSpace.space_uid,
        );
      }
      for (
        const row of database.query("SELECT message FROM budgets ORDER BY budget_uid").all() as Array<{
          message: Uint8Array;
        }>
      ) {
        const budget = recoveryOperations.decodeStoredCanonical(
          BudgetSchema,
          row.message,
          "stored Budget is invalid during recovery audit",
        );
        recoveryOperations.validateStoredBudgetMirrors(database, budget);
        if (
          budget.warningThresholdPercents.length
            > budgetStorageLimits.maxWarningThresholdCount
        ) {
          throw new DurableBudgetCapacityError(
            "max_warning_threshold_count",
            budgetStorageLimits.maxWarningThresholdCount,
          );
        }
        recoveryOperations.budgetView(database, budget, now);
      }
    }).immediate();
    recoveryHooks.materializeExpiredBudgetAsks(runtime.trustedNow());
    const now = runtime.trustedNow();
    for (const deadline of lg3ListPendingVoiceRouteAskDeadlines(runtime.lg3)) {
      if (timestampDate(deadline.expiresAt, "Voice route Ask deadline") <= now) {
        recoveryHooks.expireVoiceRouteAskIfDue(deadline.askUid, now);
      }
    }
    if (options.bundleStaging !== undefined) {
      recoveryHooks.reconcileBundleStages(clock());
    }
    return runtime;
  } catch (error) {
    database.close(false);
    throw normalizeSQLiteError(error);
  }
}
