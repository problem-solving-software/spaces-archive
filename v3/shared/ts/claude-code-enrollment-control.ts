import type { CodexWorkerControl, CodexWorkerStartResult, CodexWorkerProbeAccountResult } from "./codex-enrollment-state.ts";
import type { CLAUDE_CODE_HARNESS_REF } from "./claude-code-command.ts";
import type { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "./installed-claude-code-profile.ts";

export interface ClaudeCodeWorkerAccountRequest {
  readonly generation: number;
  readonly harnessRef: typeof CLAUDE_CODE_HARNESS_REF;
  readonly providerStateRef: typeof CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
  readonly sealSha256: Uint8Array;
}

/** Provider-specific starts, with the existing provider-neutral control lifecycle. */
export interface ClaudeCodeWorkerControl extends Pick<CodexWorkerControl, "cancel" | "poll"> {
  readonly begin: (request: ClaudeCodeWorkerAccountRequest & { readonly modeRef: "auth.host_login" })
    => Promise<CodexWorkerStartResult>;
  readonly probeAccount: (request: ClaudeCodeWorkerAccountRequest) => Promise<CodexWorkerProbeAccountResult>;
}

/** Shared lifecycle adapters accept only these two closed provider tuples. */
export interface HarnessWorkerControl extends Pick<CodexWorkerControl, "cancel" | "poll"> {
  readonly begin: (request: Parameters<CodexWorkerControl["begin"]>[0]
    | Parameters<ClaudeCodeWorkerControl["begin"]>[0]) => Promise<CodexWorkerStartResult>;
  readonly probeAccount: (request: Parameters<CodexWorkerControl["probeAccount"]>[0]
    | ClaudeCodeWorkerAccountRequest) => Promise<CodexWorkerProbeAccountResult>;
}
