export const CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF =
  "spaces.provider-state.claude-code.default.v1";
/** The existing local user's own CLI account (spec 05, September 6 2026 amendment). A distinct
 * opaque selector: it never renames, replaces or relabels the managed selector above. */
export const CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF =
  "spaces.provider-state.claude-code.local-user.v1";
export const CLAUDE_CODE_EXECUTABLE_PATH =
  "/opt/homebrew/Caskroom/claude-code/2.1.236/claude";
export const CLAUDE_CODE_VERSION = "2.1.236";
export const CLAUDE_CODE_EXECUTABLE_REF = "anthropic.claude-code";
export const INSTALLED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS = Object.freeze(
  ["CLAUDE_CONFIG_DIR", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"] as const,
);
export const INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS = 300_000n;
