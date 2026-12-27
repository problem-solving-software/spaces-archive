import { INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS } from
  "../../shared/ts/installed-claude-code-profile.ts";
import { createClaudeCodeHarness } from "./claude-code-harness.ts";
import { readInstalledClaudeCodeSealFromEnvironment } from
  "./installed-claude-code-seal.ts";
import { InstalledCodexSealError } from "./installed-codex-seal.ts";
import type { HarnessRunner } from "./production-runtime.ts";
import type { NativeProviderProfile } from "./production-provider-profiles.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

/** Builds the operation-26 handler only after all six broker-authored seal keys parse. */
export function createProductionClaudeCodeHarness(
  profile: NativeProviderProfile,
): HarnessRunner {
  let sealedIdentity;
  try {
    sealedIdentity = readInstalledClaudeCodeSealFromEnvironment();
  } catch (error) {
    if (error instanceof InstalledCodexSealError) throw new WorkerRuntimeError(error.code);
    throw error;
  }
  return async (context) => {
    const prefixes = context.lease.contextManifest?.workspacePathPrefixes;
    if (prefixes === undefined || prefixes.length !== 1 || prefixes[0] === undefined) {
      throw new WorkerRuntimeError("WORKER_PROVIDER_PROFILE_INVALID");
    }
    return createClaudeCodeHarness({
      executablePath: profile.executable,
      profileRoot: profile.providerHome,
      cwd: prefixes[0],
      temporaryDirectory: profile.temporaryDirectory,
      wallTimeMs: Number(INSTALLED_CLAUDE_CODE_MAXIMUM_WALL_TIME_MS),
      verifiedSpawn: { sealedIdentity },
    })(context);
  };
}
