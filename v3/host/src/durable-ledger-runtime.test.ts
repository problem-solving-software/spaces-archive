import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DurableSpaceLedgerIntelligenceDelivery } from "./durable-space-ledger-intelligence-delivery.ts";
import { ProviderTerminalEvidenceValidatorRegistry } from "./provider-terminal-evidence.ts";
import { DurableLedgerRuntime, type DurableLedgerRuntimeOptions } from "./durable-ledger-runtime.ts";

function runtime(clock: () => Date = () => new Date("2026-01-01T00:00:00.000Z")) {
  const database = new Database(":memory:");
  const askStorageLimits = {
    maxPendingAsksPerSpace: 3,
    maxPendingAsksHostWide: 4,
    maxAskPageSize: 5,
  };
  const options: DurableLedgerRuntimeOptions = {
    database,
    clock,
    hostGeneration: 7n,
    bundleStaging: undefined,
    providerTerminalEvidenceValidators: new ProviderTerminalEvidenceValidatorRegistry(),
    usagePricingCatalog: undefined,
    budgetAdmissionRuntimePolicy: undefined,
    autonomyLeaseAuthorityResolver: undefined,
    autonomyApprovalPolicy: undefined,
    autonomyAuthorityUid: undefined,
    autonomyHostUid: undefined,
    askStorageLimits,
    budgetStorageLimits: {
      maxBudgetsPerHost: 3, maxBudgetsPerSpace: 2,
      maxWarningThresholdCount: 2, maxBudgetPageSize: 5,
    },
    workStorageLimits: {
      maxPageSize: 5, maxWorkItemsPerSpace: 3, maxActiveAttemptsPerSpace: 2,
      maxSchedulesPerSpace: 2, maxCommandTimeoutMilliseconds: 1_000,
      maxVerificationCommands: 2, maxCommandResultBytes: 100,
      maxMissedRunGraceMilliseconds: 1_000,
    },
    voiceStorageLimits: {
      maxCaptureDurationMilliseconds: 1_000, maxRawAudioBytes: 100,
      maxOfflineAudioRetentionMilliseconds: 1_000, maxFinalTranscriptBytes: 100,
      maxRouteCandidateCount: 2, maxSpokenTextScalarCount: 10,
      maxStreamedAudioBytes: 100, maxStreamedAudioDurationMilliseconds: 1_000,
    },
    boardEventMaxFrameBytes: undefined,
    grantAuditEventMaxFrameBytes: undefined,
    workDispatchAuthorityPolicy: undefined,
    workDispatchAuthorityPolicyRevisionSha256: undefined,
    grantEvaluatorAuthority: undefined,
    grantEvaluatorAuthorityRevisionSha256: undefined,
    grantPromptPolicy: undefined,
    grantPromptPolicyBytes: undefined,
    requiredParticipants: [],
    diagnosticSink: undefined,
    intelligenceDelivery: new DurableSpaceLedgerIntelligenceDelivery(database, undefined),
  };
  return { runtime: new DurableLedgerRuntime(options), database, askStorageLimits };
}

test("snapshots configuration and lazily reuses lg3", () => {
  const value = runtime();
  expect(value.runtime.askStorageLimits).toBe(value.askStorageLimits);
  expect(value.runtime.lg3).toBe(value.runtime.lg3);
  const cachedContext = value.runtime.lg3.ctxCache;
  value.runtime.lg3.ctxCache = cachedContext;
  expect(value.runtime.lg3.ctxCache).toBe(cachedContext);
  value.runtime.close();
  value.database.close(false);
});

test("lg3 live state setters round-trip and trustedNow is monotone", () => {
  const current = new Date("2026-01-01T00:00:01.000Z");
  const value = runtime(() => new Date(current));
  const first = value.runtime.trustedNow();
  expect(value.runtime.trustedNow().getTime()).toBe(first.getTime());
  value.runtime.lg3.principalAuthorizationReadyHead = undefined;
  expect(value.runtime.lg3.principalAuthorizationReadyHead).toBeUndefined();
  value.runtime.close();
  value.database.close(false);
});

test("close clears publication listeners", () => {
  const value = runtime();
  let calls = 0;
  value.runtime.publication.observeAttentionChanges(() => { calls += 1; });
  value.runtime.close();
  value.runtime.publication.publishAttentionChange(1n);
  expect(calls).toBe(0);
  value.database.close(false);
});
