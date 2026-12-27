const COMMANDS = new Set([
  "--provider-turn-cleanup",
  "--installed-codex-preflight",
  "--codex-enrollment",
  "--codex-account-probe",
  "--claude-code-account-probe",
  "--claude-code-local-account-probe",
  "--claude-code-enrollment",
  "--codex-compatibility-diagnostic",
  "--codex-compatibility-classifier",
  "--codex-app-server-observer",
]);

export function productionEntrypointCommand(
  invocationArguments: readonly string[],
): string | undefined {
  if (invocationArguments.length !== 1) return undefined;
  const command = invocationArguments[0];
  return command !== undefined && COMMANDS.has(command) ? command : undefined;
}
