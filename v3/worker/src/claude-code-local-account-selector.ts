/** Exact account-source selection. Unknown selectors never fall back to another account. */
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";

export const CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF =
  "spaces.provider-state.claude-code.local-user.v1";

/** Exactly the environment the native local-account builder emits, in emitted order.
 *
 * `USER` is present because the installed CLI reports the existing account only when both `HOME`
 * and `USER` are set. `CLAUDE_CONFIG_DIR` is deliberately absent: overriding it suppressed the
 * account even with `USER` present, so this probe preserves the observed default lookup by
 * omitting the override entirely. The CLI's internal mechanism is not established. `TMPDIR` remains the separately validated Spaces-owned path.
 */
export const CLAUDE_CODE_LOCAL_ACCOUNT_ENVIRONMENT_KEY_REFS = Object.freeze(
  ["HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR", "USER"] as const,
);

export type ClaudeCodeAccountProbePurpose = "managed" | "local-user";

export function isClaudeCodeLocalAccountSelector(selector: unknown): boolean {
  return typeof selector === "string" && selector === CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF;
}

/** Rejects unrecognized selectors without choosing another account source. */
export function selectClaudeCodeAccountProbePurpose(selector: unknown): ClaudeCodeAccountProbePurpose | undefined {
  if (isClaudeCodeLocalAccountSelector(selector)) return "local-user";
  if (selector === CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF) return "managed";
  return undefined;
}
