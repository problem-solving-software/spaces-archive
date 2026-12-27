import type { ProviderModelCatalogue } from "./provider-model-catalogue.ts";

/** The only harness admitted by the Host enrollment flow. */
export const CODEX_HARNESS_REF = "openai.codex-app-server" as const;
/** The only authentication mode admitted for the protected Codex profile. */
export const CODEX_LOGIN_MODE_REF = "auth.host_login" as const;
/** Opaque selector for the one persistent provider profile. */
export const CODEX_PROFILE_REF = "spaces.provider-state.codex.default.v1" as const;

export const CODEX_LAYOUT_STATES = Object.freeze([
  "unknown",
  "absent",
  "partial",
  "unsafe",
  "ready",
] as const);
export type CodexLayoutState = (typeof CODEX_LAYOUT_STATES)[number];

export const CODEX_LAYOUT_REASON_REFS = Object.freeze([
  "owner",
  "mode",
  "symlink",
  "ancestor",
  "nonempty_partial",
] as const);
export type CodexLayoutReasonRef = (typeof CODEX_LAYOUT_REASON_REFS)[number];

export interface CodexProfileLayout {
  readonly state: CodexLayoutState;
  readonly reason?: CodexLayoutReasonRef;
}

export const CODEX_FLOW_STATES = Object.freeze([
  "idle",
  "starting",
  "waiting_for_user",
  "cancelling",
  "cancelled",
  "verifying_account",
  "completed",
  "failed",
  "expired",
] as const);
export type CodexEnrollmentFlowState = (typeof CODEX_FLOW_STATES)[number];

export const CODEX_HARNESS_STATES = Object.freeze([
  "UNAVAILABLE",
  "NEEDS_INSTALL",
  "NEEDS_AUTH",
  "AUTHENTICATING",
  "READY",
  "DEGRADED",
  "ERROR",
] as const);
export type CodexHarnessState = (typeof CODEX_HARNESS_STATES)[number];

export type CodexGrantDecision = "allow" | "deny";

export interface CodexEnrollmentBeginRequest {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly idempotencyKey: string;
  readonly harnessRef: string;
  readonly modeRef: string;
}

export interface CodexEnrollmentCancelRequest {
  readonly principalUid: string;
  readonly sessionUid: string;
  readonly clientUid?: string;
  readonly harnessRef: string;
  readonly authenticationRef: string;
}

export type CodexWorkerStartResult =
  | {
      /** Worker-minted opaque flow reference; Host never creates or rewrites it. */
      readonly authenticationRef: string;
      readonly state: "WAITING_FOR_USER";
      /** Bounded HTTPS instruction returned by the provider; never a credential. */
      readonly authorizationUrl: string;
      readonly accountDisplayName?: never;
      readonly expiresAt: number | Date;
    }
  | {
      /** Worker-minted opaque flow reference; Host never creates or rewrites it. */
      readonly authenticationRef: string;
      readonly state: "ACCOUNT_ALREADY_PRESENT";
      /** Account display metadata is Worker-provided and display-safe only. */
      readonly accountDisplayName?: string;
      readonly authorizationUrl?: never;
      readonly expiresAt: number | Date;
    };

export type CodexWorkerPollResult =
  | {
      readonly generation: number;
      readonly authenticationRef: string;
      readonly state: "STARTING" | "WAITING_FOR_USER" | "VERIFYING_ACCOUNT";
      readonly reaped: false;
      readonly accountPresent: false;
      readonly accountDisplayName?: never;
      readonly failureReason?: never;
    }
  | {
      readonly generation: number;
      readonly authenticationRef: string;
      readonly state: "COMPLETED";
      readonly reaped: true;
      readonly accountPresent: true;
      readonly accountDisplayName?: string;
      readonly failureReason?: never;
    }
  | {
      readonly generation: number;
      readonly authenticationRef: string;
      readonly state: "CANCELLED" | "EXPIRED" | "FAILED";
      readonly reaped: true;
      readonly accountPresent: false;
      readonly accountDisplayName?: never;
      readonly failureReason?: "provider_login_failed" | "account_not_authenticated" |
        "provider_protocol_violation" | "provider_process_exited" | "provider_unavailable";
    };

export interface CodexWorkerProbeAccountResult {
  readonly accountPresent: boolean;
  readonly accountDisplayName?: string;
  readonly modelCatalogue?: ProviderModelCatalogue;
}

export interface CodexWorkerCancelRequest {
  readonly generation: number;
  readonly authenticationRef?: string;
}

export interface CodexWorkerCancelResult {
  readonly generation: number;
  readonly authenticationRef?: string;
  readonly reaped: boolean;
}

/**
 * Host's narrow Worker-control seam. The Worker keeps provider login ids and
 * credential stores behind this interface; none are represented in its
 * request, response, or public snapshots.
 */
export interface CodexWorkerControl {
  readonly begin: (request: {
    readonly generation: number;
    readonly harnessRef: typeof CODEX_HARNESS_REF;
    readonly providerStateRef: typeof CODEX_PROFILE_REF;
    readonly modeRef: typeof CODEX_LOGIN_MODE_REF;
    readonly sealSha256: Uint8Array;
  }) => Promise<CodexWorkerStartResult>;
  readonly cancel: (request: CodexWorkerCancelRequest) => Promise<CodexWorkerCancelResult>;
  readonly poll: (request: {
    readonly generation: number;
    readonly authenticationRef: string;
    readonly acknowledgeTerminal: boolean;
  }) => Promise<CodexWorkerPollResult>;
  readonly probeAccount: (request: {
    readonly generation: number;
    readonly harnessRef: typeof CODEX_HARNESS_REF;
    readonly providerStateRef: typeof CODEX_PROFILE_REF;
    readonly sealSha256: Uint8Array;
  }) => Promise<CodexWorkerProbeAccountResult>;
}

export interface CodexHarnessDescriptor {
  readonly harnessRef: typeof CODEX_HARNESS_REF;
  readonly displayName: "ChatGPT Codex";
  readonly state: CodexHarnessState;
  readonly featureRefs: readonly [typeof CODEX_LOGIN_MODE_REF];
  readonly authenticationRef?: string;
  /** Host-effective earlier-of-provider/ten-minute deadline, privacy-shaped with the ref. */
  readonly effectiveExpiresAt?: number;
  readonly accountDisplayName?: string;
  readonly errorReasonRef?: "worker_unavailable" | "invalid_worker_response";
}

export interface ClaudeCodeHarnessDescriptor extends Omit<CodexHarnessDescriptor, "harnessRef" | "displayName"> {
  readonly harnessRef: "anthropic.claude-code";
  readonly displayName: "Claude Code";
}

export interface CodexEnrollmentSnapshot {
  readonly flowState: CodexEnrollmentFlowState;
  readonly layout: CodexProfileLayout;
  readonly harness: CodexHarnessDescriptor | ClaudeCodeHarnessDescriptor;
  readonly authenticationRef?: string;
  readonly authorizationUrl?: string;
  readonly expiresAt?: number;
  readonly accountDisplayName?: string;
}

export interface CodexEnrollmentViewer {
  readonly principalUid: string;
  readonly sessionUid: string;
}

export interface CodexEnrollmentTerminalCommitIntent {
  readonly generation: number;
  readonly authenticationRef: string;
  readonly epoch: number;
  readonly state: "COMPLETED" | "CANCELLED" | "EXPIRED" | "FAILED";
  readonly accountPresent: boolean;
  readonly accountDisplayName?: string;
  readonly modelCatalogue?: ProviderModelCatalogue;
  readonly failureReason?: string;
}

export interface CodexEnrollmentActivationRecord {
  readonly generation: number;
  readonly authenticationRef: string;
  readonly accountDisplayName?: string;
}

export interface CodexEnrollmentCleanupCommitReceipt {
  readonly generation: number;
  readonly authenticationRef?: string;
  readonly reaped: true;
  readonly reason: "cancelled" | "expired" | "restart" | "grant_cutoff" | "failed_start";
}

export interface CodexEnrollmentDurableReceipt {
  readonly committed: true;
}

export interface CodexEnrollmentActivationResult {
  readonly activated: boolean;
}
