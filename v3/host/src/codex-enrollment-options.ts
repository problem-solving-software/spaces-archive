import type {
  CodexEnrollmentActivationRecord,
  CodexEnrollmentActivationResult,
  CodexEnrollmentBeginRequest,
  CodexEnrollmentCancelRequest,
  CodexEnrollmentCleanupCommitReceipt,
  CodexEnrollmentDurableReceipt,
  CodexEnrollmentTerminalCommitIntent,
  CodexGrantDecision,
  CodexProfileLayout,
  CodexWorkerControl,
} from "../../shared/ts/codex-enrollment-state.ts";
import type { ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";

export interface CodexEnrollmentAdmission {
  readonly localOwner: boolean;
  readonly freshPresence: boolean;
  readonly grant: CodexGrantDecision;
  readonly localOwnerPrincipalUid?: string;
}

export interface CodexEnrollmentFlowOptions {
  readonly harnessRef?: "openai.codex-app-server";
  readonly worker: CodexWorkerControl;
  readonly sealSha256: Uint8Array;
  readonly now?: () => number;
  readonly layout?: CodexProfileLayout;
  readonly installationTrusted?: boolean;
  readonly hostDeadlineMs?: number;
  /** Production composition supplies validated local-presence/grant evidence here. */
  readonly authorizeBegin: (
    request: Pick<CodexEnrollmentBeginRequest, "principalUid" | "sessionUid" | "clientUid" | "harnessRef" | "modeRef" | "idempotencyKey">,
  ) => CodexEnrollmentAdmission | Promise<CodexEnrollmentAdmission>;
  readonly authorizeCancel: (
    request: Pick<CodexEnrollmentCancelRequest, "principalUid" | "sessionUid" | "clientUid" | "harnessRef" | "authenticationRef">,
  ) => CodexEnrollmentAdmission | Promise<CodexEnrollmentAdmission>;
  readonly durableCommit: (intent: CodexEnrollmentTerminalCommitIntent) => Promise<CodexEnrollmentDurableReceipt>;
  readonly durableCommitCleanup: (receipt: CodexEnrollmentCleanupCommitReceipt) => Promise<CodexEnrollmentDurableReceipt>;
  readonly recordActivation: (record: CodexEnrollmentActivationRecord) => Promise<CodexEnrollmentActivationResult>;
}

export interface ClaudeCodeEnrollmentFlowOptions extends Omit<CodexEnrollmentFlowOptions, "worker" | "harnessRef"> {
  readonly harnessRef: "anthropic.claude-code";
  readonly worker: ClaudeCodeWorkerControl;
}
