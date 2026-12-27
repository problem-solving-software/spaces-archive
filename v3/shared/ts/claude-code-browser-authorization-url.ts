import { canonicalClaudeCodeAuthorizationUrl } from "./codex-authorization-url.ts";

/** URL shape only. The native supervisor must separately authenticate live enrollment custody. */
export function canonicalClaudeCodeBrowserAuthorizationUrl(value: unknown): string {
  const original = canonicalClaudeCodeAuthorizationUrl(value);
  const url = new URL(original);
  if (url.pathname !== "/cai/oauth/authorize" || original.includes("#")) invalid();
  const redirects = url.searchParams.getAll("redirect_uri");
  if (redirects.length !== 1) invalid();
  // Match before URL normalization: no implicit ports, userinfo, host aliases, or suffixes.
  const match = /^http:\/\/localhost:([1-9][0-9]{0,4})\/callback$/u.exec(redirects[0]!);
  if (match === null || Number(match[1]) > 65_535) invalid();
  return original;
}

function invalid(): never {
  throw new TypeError("invalid Claude Code browser authorization URL");
}
