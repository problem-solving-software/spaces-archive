import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureNativeHostedClaudeCodeWorkspace,
  ensureNativeHostedCodexWorkspace,
} from "./native-hosted-workspace.ts";

function temporaryDirectory(prefix: string): { path: string; cleanup: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

test("creates separate fixed 0700 Codex and Claude workspaces", () => {
  const directory = temporaryDirectory("spaceskit-hosted-workspaces-");
  try {
    const codex = ensureNativeHostedCodexWorkspace(directory.path);
    const claude = ensureNativeHostedClaudeCodeWorkspace(directory.path);
    const canonicalDirectory = realpathSync(directory.path);
    expect(codex).toBe(join(canonicalDirectory, "HostedCodexWorkspace"));
    expect(claude).toBe(join(canonicalDirectory, "HostedClaudeCodeWorkspace"));
    expect(lstatSync(codex).mode & 0o777).toBe(0o700);
    expect(lstatSync(claude).mode & 0o777).toBe(0o700);
    expect(ensureNativeHostedCodexWorkspace(directory.path)).toBe(codex);
    expect(ensureNativeHostedClaudeCodeWorkspace(directory.path)).toBe(claude);
  } finally {
    directory.cleanup();
  }
});

test("refuses a Claude symlink and a Codex workspace with the wrong mode", () => {
  const directory = temporaryDirectory("spaceskit-hosted-workspace-check-");
  try {
    symlinkSync("/private/tmp", join(directory.path, "HostedClaudeCodeWorkspace"));
    expect(() => ensureNativeHostedClaudeCodeWorkspace(directory.path)).toThrow("protected canonical");
    const codex = ensureNativeHostedCodexWorkspace(directory.path);
    chmodSync(codex, 0o755);
    expect(() => ensureNativeHostedCodexWorkspace(directory.path)).toThrow("protected canonical");
  } finally {
    directory.cleanup();
  }
});
