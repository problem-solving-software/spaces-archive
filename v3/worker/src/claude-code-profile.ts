/**
 * Private-profile law for the Claude Code harness (spec 05 §6, "dedicated root").
 *
 * The profile root, its `.claude` child, and the effective `TMPDIR` hold the
 * provider's credentials and session state, so each must be a canonical,
 * symlink-free directory owned by the effective uid with mode exactly 0700.
 * This module only observes: it never creates, chmods, chowns, or deletes.
 * An unsafe layout fails closed before any child is spawned.
 */

import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { WorkerRuntimeError } from "./production-runtime.ts";

export type ClaudeCodeProfileRoleRef = "profile_root" | "config_dir" | "temporary_dir";

export const CLAUDE_CODE_PRIVATE_DIRECTORY_MODE = 0o700;

/** Names the offending role, never the path. */
export class ClaudeCodeProfileError extends WorkerRuntimeError {
  constructor(readonly roleRef: ClaudeCodeProfileRoleRef) {
    super("HARNESS_PROFILE_UNSAFE");
    this.name = "ClaudeCodeProfileError";
  }
}

/**
 * Checks each role's directory with no-follow observations: absolute and
 * canonical, not `/`, a directory rather than a link, owned by the effective
 * uid, and mode 0700 with no setuid/setgid/sticky bits. Throws on the first
 * violation; a stat failure of any kind is a violation.
 */
export function requirePrivateProfileDirectories(
  directories: Readonly<Record<ClaudeCodeProfileRoleRef, string>>,
): void {
  const uid = process.getuid?.();
  for (const [roleRef, path] of Object.entries(directories) as
    [ClaudeCodeProfileRoleRef, string][]) {
    if (uid === undefined || !isPrivateDirectory(path, uid)) {
      throw new ClaudeCodeProfileError(roleRef);
    }
  }
}

function isPrivateDirectory(path: string, uid: number): boolean {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep) return false;
  try {
    const status = lstatSync(path);
    return status.isDirectory() && !status.isSymbolicLink() && status.uid === uid &&
      (status.mode & 0o7777) === CLAUDE_CODE_PRIVATE_DIRECTORY_MODE &&
      realpathSync(path) === path;
  } catch {
    return false;
  }
}
