/** The native spawn module's closed export surface.
 *
 * The Codex-only test image exposes seven functions. An image may add the one Codex observer
 * spawn (the read-only app-server child the supervised observer lane runs), the three Claude
 * account functions — the turn spawn and one status probe per admitted account source — and,
 * after those, the two Claude enrollment functions. Each group is atomic: a build cannot ship one
 * account source's probe without the other, and enrollment requires the whole account group.
 * No other export is accepted. The production image ships every group: thirteen functions,
 * pinned on the native side by `verify-worker-runtime-build-config.rb`.
 */
const CODEX_EXPORTS = [
  "closeEnrollmentMainOutput",
  "interrupt",
  "spawnVerifiedInstalledCodex",
  "spawnVerifiedInstalledCodexSchema",
  "spawnVerifiedInstalledCodexVersion",
  "terminate",
  "wait",
] as const;
const CODEX_OBSERVER_EXPORTS = [
  "spawnVerifiedInstalledCodexObserver",
] as const;
const CLAUDE_ACCOUNT_EXPORTS = [
  "spawnVerifiedInstalledClaudeCode",
  "spawnVerifiedInstalledClaudeCodeAccountProbe",
  "spawnVerifiedInstalledClaudeCodeLocalAccountProbe",
] as const;
const CLAUDE_ENROLLMENT_EXPORTS = [
  "spawnVerifiedInstalledClaudeCodeLogin",
  "takeClaudeCodeBrowserRequest",
] as const;

/** Every export the full production image carries, for callers that pin the whole surface. */
export const PRODUCTION_CODEX_ADDON_EXPORTS: readonly string[] = Object.freeze([
  ...CODEX_EXPORTS,
  ...CODEX_OBSERVER_EXPORTS,
  ...CLAUDE_ACCOUNT_EXPORTS,
  ...CLAUDE_ENROLLMENT_EXPORTS,
]);

/**
 * Returns true only for an exact group composition: the seven Codex functions, optionally the
 * observer spawn, optionally the Claude account group, and the enrollment group only on top of
 * the account group. Any other key, and any expected key that is not a function, is malformed.
 */
export function hasExactCodexAddonExports(addon: unknown): boolean {
  if (addon === null || typeof addon !== "object") return false;
  const record = addon as Record<string, unknown>;
  const hasAny = (names: readonly string[]) => names.some((name) => Object.hasOwn(record, name));
  const hasObserver = hasAny(CODEX_OBSERVER_EXPORTS);
  const hasAccount = hasAny(CLAUDE_ACCOUNT_EXPORTS);
  const hasEnrollment = hasAny(CLAUDE_ENROLLMENT_EXPORTS);
  const expected = [
    ...CODEX_EXPORTS,
    ...(hasObserver ? CODEX_OBSERVER_EXPORTS : []),
    ...(hasEnrollment
      ? [...CLAUDE_ACCOUNT_EXPORTS, ...CLAUDE_ENROLLMENT_EXPORTS]
      : hasAccount
      ? CLAUDE_ACCOUNT_EXPORTS
      : []),
  ];
  return JSON.stringify(Object.keys(record).sort()) === JSON.stringify([...expected].sort()) &&
    expected.every((name) => typeof record[name] === "function");
}
