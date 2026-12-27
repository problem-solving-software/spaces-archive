import { Database } from "bun:sqlite";
import type { Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { PrincipalAuthorizationHead } from "./principal-authorization-feed.ts";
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
import type { ProviderTerminalEvidenceValidatorRegistry } from "./provider-terminal-evidence.ts";
import type { HostUsagePricingCatalog } from "./host-usage-pricing.ts";
import type { DurableLedgerDiagnosticSink } from "./durable-ledger-diagnostics.ts";
import type { DurableSpaceLedgerIntelligenceDelivery } from "./durable-space-ledger-intelligence-delivery.ts";
import type { IntelligenceTurnEffects } from "./durable-intelligence-turn.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { DurableLedgerPublication } from "./durable-ledger-publication.ts";
import { lg3TrustedNow, type lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";

export interface DurableLedgerRuntimeOptions {
  readonly database: Database;
  readonly clock: () => Date;
  readonly hostGeneration: bigint;
  readonly bundleStaging: BundleStagingStore | undefined;
  readonly providerTerminalEvidenceValidators: ProviderTerminalEvidenceValidatorRegistry;
  readonly usagePricingCatalog: HostUsagePricingCatalog | undefined;
  readonly budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined;
  readonly autonomyLeaseAuthorityResolver: lg3Ctx["autonomyLeaseAuthorityResolver"];
  readonly autonomyApprovalPolicy: DurableAutonomyApprovalPolicy | undefined;
  readonly autonomyAuthorityUid: ((prefix: "aut" | "grt") => string) | undefined;
  readonly autonomyHostUid: string | undefined;
  readonly askStorageLimits: AskStorageLimits;
  readonly budgetStorageLimits: BudgetStorageLimits;
  readonly workStorageLimits: WorkStorageLimits;
  readonly voiceStorageLimits: VoiceStorageLimits;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly grantAuditEventMaxFrameBytes: number | undefined;
  readonly workDispatchAuthorityPolicy: DurableWorkDispatchAuthorityPolicy | undefined;
  readonly workDispatchAuthorityPolicyRevisionSha256: Uint8Array | undefined;
  readonly grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined;
  readonly grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined;
  readonly grantPromptPolicy: DurableGrantPromptPolicy | undefined;
  readonly grantPromptPolicyBytes: Uint8Array | undefined;
  readonly requiredParticipants: readonly Participant[];
  readonly diagnosticSink: DurableLedgerDiagnosticSink | undefined;
  readonly intelligenceDelivery: DurableSpaceLedgerIntelligenceDelivery;
}

export class DurableLedgerRuntime {
  readonly database!: Database;
  readonly clock!: () => Date;
  readonly hostGeneration!: bigint;
  readonly bundleStaging: BundleStagingStore | undefined;
  readonly providerTerminalEvidenceValidators!: ProviderTerminalEvidenceValidatorRegistry;
  readonly usagePricingCatalog: HostUsagePricingCatalog | undefined;
  readonly budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined;
  readonly autonomyLeaseAuthorityResolver: lg3Ctx["autonomyLeaseAuthorityResolver"];
  readonly autonomyApprovalPolicy: DurableAutonomyApprovalPolicy | undefined;
  readonly autonomyAuthorityUid: ((prefix: "aut" | "grt") => string) | undefined;
  readonly autonomyHostUid: string | undefined;
  readonly askStorageLimits!: AskStorageLimits;
  readonly budgetStorageLimits!: BudgetStorageLimits;
  readonly workStorageLimits!: WorkStorageLimits;
  readonly voiceStorageLimits!: VoiceStorageLimits;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly grantAuditEventMaxFrameBytes: number | undefined;
  readonly workDispatchAuthorityPolicy: DurableWorkDispatchAuthorityPolicy | undefined;
  readonly workDispatchAuthorityPolicyRevisionSha256: Uint8Array | undefined;
  readonly grantEvaluatorAuthority: DurableGrantEvaluatorAuthority | undefined;
  readonly grantEvaluatorAuthorityRevisionSha256: Uint8Array | undefined;
  readonly grantPromptPolicy: DurableGrantPromptPolicy | undefined;
  readonly grantPromptPolicyBytes: Uint8Array | undefined;
  readonly requiredParticipants!: readonly Participant[];
  readonly diagnosticSink: DurableLedgerDiagnosticSink | undefined;
  readonly publication: DurableLedgerPublication;
  readonly #intelligenceDelivery: DurableSpaceLedgerIntelligenceDelivery;
  #lg3Cache: lg3Ctx | undefined;
  #ctxCache: lg3Ctx["ctxCache"];
  #principalAuthorizationReadyHead: PrincipalAuthorizationHead | undefined;

  constructor(options: DurableLedgerRuntimeOptions) {
    Object.assign(this, options);
    this.publication = new DurableLedgerPublication(options.database);
    this.#intelligenceDelivery = options.intelligenceDelivery;
  }

  get lg3(): lg3Ctx {
    if (this.#lg3Cache === undefined) {
      const self = this;
      this.#lg3Cache = {
        askStorageLimits: this.askStorageLimits,
        autonomyHostUid: this.autonomyHostUid,
        autonomyLeaseAuthorityResolver: this.autonomyLeaseAuthorityResolver,
        boardEventMaxFrameBytes: this.boardEventMaxFrameBytes,
        budgetAdmissionRuntimePolicy: this.budgetAdmissionRuntimePolicy,
        budgetStorageLimits: this.budgetStorageLimits,
        bundleStaging: this.bundleStaging,
        clock: this.clock,
        database: this.database,
        grantAuditEventMaxFrameBytes: this.grantAuditEventMaxFrameBytes,
        grantEvaluatorAuthority: this.grantEvaluatorAuthority,
        grantPromptPolicy: this.grantPromptPolicy,
        providerTerminalEvidenceValidators: this.providerTerminalEvidenceValidators,
        requiredParticipants: this.requiredParticipants,
        voiceStorageLimits: this.voiceStorageLimits,
        workStorageLimits: this.workStorageLimits,
        workDispatchAuthorityPolicy: this.workDispatchAuthorityPolicy,
        workDispatchAuthorityPolicyRevisionSha256: this.workDispatchAuthorityPolicyRevisionSha256,
        autonomyAuthorityUid: this.autonomyAuthorityUid,
        autonomyApprovalPolicy: this.autonomyApprovalPolicy,
        usagePricingCatalog: this.usagePricingCatalog,
        diagnosticSink: this.diagnosticSink,
        hostGeneration: this.hostGeneration,
        get ctxCache() { return self.#ctxCache; },
        set ctxCache(v) { self.#ctxCache = v; },
        get principalAuthorizationReadyHead() { return self.#principalAuthorizationReadyHead; },
        set principalAuthorizationReadyHead(v) { self.#principalAuthorizationReadyHead = v; },
      };
    }
    return this.#lg3Cache!;
  }

  trustedNow(): Date { return lg3TrustedNow(this.lg3); }

  intelligenceTurnEffects(): IntelligenceTurnEffects {
    return {
      usagePricingCatalog: this.usagePricingCatalog,
      publishSpace: (spaceUid, envelopes) => this.publication.publishCommit(spaceUid, envelopes),
      publishAttention: (sequence) => this.publication.publishAttentionChange(sequence),
      deliverAccountingCapSiblingSuspension: (...input) => this.#intelligenceDelivery.deliver(...input),
      recordReconciliationFailure: (turnUid, error) => this.#intelligenceDelivery.recordFailure(turnUid, error),
    };
  }

  grantManagementReadEffects(materializeExpiry: GrantManagementReadEffects["materializeExpiry"]): GrantManagementReadEffects {
    return {
      materializeExpiry,
      publishGrantAudit: (envelopes) => this.publication.publishGrantAuditCommit(envelopes),
      publishSpace: (commit) => this.publication.publishCommit(commit.spaceUid, [commit.envelope]),
      publishAttention: (sequence) => this.publication.publishAttentionChange(sequence),
    };
  }

  setIntelligenceAccountingCapSiblingDelivery(delivery: IntelligenceTurnEffects["deliverAccountingCapSiblingSuspension"]): void {
    this.#intelligenceDelivery.set(delivery);
  }

  close(): void { this.publication.close(); }

  get intelligenceDeliveryValue(): DurableSpaceLedgerIntelligenceDelivery {
    return this.#intelligenceDelivery;
  }
}
