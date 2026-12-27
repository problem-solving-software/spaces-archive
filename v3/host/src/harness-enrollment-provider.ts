import { CODEX_HARNESS_REF, CODEX_PROFILE_REF, CODEX_LOGIN_MODE_REF, type CodexProfileLayout } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { canonicalClaudeCodeBrowserAuthorizationUrl } from "../../shared/ts/claude-code-browser-authorization-url.ts";
import { validateAuthorizationUrl } from "./codex-enrollment-validation.ts";
import { CodexEnrollmentError } from "./codex-enrollment-error.ts";
import type { ClaudeCodeEnrollmentFlowOptions, CodexEnrollmentFlowOptions } from "./codex-enrollment-options.ts";

/** Bind provider identity once; lifecycle code cannot substitute a different profile. */
export function bindEnrollmentProvider(options:
  Pick<CodexEnrollmentFlowOptions, "harnessRef" | "worker">
  | Pick<ClaudeCodeEnrollmentFlowOptions, "harnessRef" | "worker">) {
  if (options.harnessRef === CLAUDE_CODE_HARNESS_REF) {
    const worker = options.worker;
    return {
      harnessRef: CLAUDE_CODE_HARNESS_REF as typeof CLAUDE_CODE_HARNESS_REF,
      identity: { harnessRef: CLAUDE_CODE_HARNESS_REF, displayName: "Claude Code" } as const,
      canBeginWithLayout: (layout: CodexProfileLayout) => layout.state === "ready" ||
        (layout.state === "absent" && layout.reason === undefined),
      begin: (generation: number, sealSha256: Uint8Array) => worker.begin({
        generation, sealSha256, harnessRef: CLAUDE_CODE_HARNESS_REF,
        providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF, modeRef: CODEX_LOGIN_MODE_REF,
      }),
      probe: (generation: number, sealSha256: Uint8Array) => worker.probeAccount({
        generation, sealSha256, harnessRef: CLAUDE_CODE_HARNESS_REF,
        providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
      }),
      validateAuthorizationUrl: (value: unknown): string => {
        try { return canonicalClaudeCodeBrowserAuthorizationUrl(value); }
        catch { throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE"); }
      },
    };
  }
  if (options.harnessRef !== undefined && options.harnessRef !== CODEX_HARNESS_REF)
    throw new TypeError("unsupported enrollment provider");
  const worker = options.worker;
  return {
    harnessRef: CODEX_HARNESS_REF as typeof CODEX_HARNESS_REF,
    identity: { harnessRef: CODEX_HARNESS_REF, displayName: "ChatGPT Codex" } as const,
    canBeginWithLayout: (layout: CodexProfileLayout) => layout.state === "ready",
    begin: (generation: number, sealSha256: Uint8Array) => worker.begin({
      generation, sealSha256, harnessRef: CODEX_HARNESS_REF,
      providerStateRef: CODEX_PROFILE_REF, modeRef: CODEX_LOGIN_MODE_REF,
    }),
    probe: (generation: number, sealSha256: Uint8Array) => worker.probeAccount({
      generation, sealSha256, harnessRef: CODEX_HARNESS_REF, providerStateRef: CODEX_PROFILE_REF,
    }),
    validateAuthorizationUrl,
  };
}
