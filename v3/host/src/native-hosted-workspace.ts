import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

type HostedWorkspace = "codex" | "claude-code";

/** Creates or validates the fixed protected workspace for one installed provider. */
function ensureNativeHostedWorkspace(runtimeDirectory: string, provider: HostedWorkspace): string {
  const directoryName = provider === "codex" ? "HostedCodexWorkspace" : "HostedClaudeCodeWorkspace";
  const workspacePath = join(realpathSync(runtimeDirectory), directoryName);
  try {
    mkdirSync(workspacePath, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  const status = lstatSync(workspacePath);
  const effectiveUserId = process.geteuid?.() ?? process.getuid?.();
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    (status.mode & 0o777) !== 0o700 ||
    (effectiveUserId !== undefined && status.uid !== effectiveUserId) ||
    realpathSync(workspacePath) !== workspacePath
  ) {
    throw new TypeError(`native hosted ${provider} workspace is not a protected canonical directory`);
  }
  return workspacePath;
}

export function ensureNativeHostedCodexWorkspace(runtimeDirectory: string): string {
  return ensureNativeHostedWorkspace(runtimeDirectory, "codex");
}

export function ensureNativeHostedClaudeCodeWorkspace(runtimeDirectory: string): string {
  return ensureNativeHostedWorkspace(runtimeDirectory, "claude-code");
}
