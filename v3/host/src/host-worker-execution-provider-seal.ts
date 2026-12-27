import {
  decodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import {
  decodeInstalledClaudeCodeSeal,
  installedClaudeCodeSealSha256,
} from "../../shared/ts/installed-claude-code-seal.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import {
  HostWorkerExecutionError,
  type WorkerRelay,
  WorkerLaunchProfile,
} from "./host-worker-execution-contracts.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

interface AcquiredProviderSeal {
  readonly seal: Uint8Array;
  readonly providerSeal: InstalledProviderSeal;
}

export async function acquireInstalledProviderSeal(
  relay: WorkerRelay,
  launchProfile: WorkerLaunchProfile,
): Promise<AcquiredProviderSeal | undefined> {
  const isCodex = launchProfile === WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1;
  const isClaude = launchProfile ===
    WorkerLaunchProfile.CLAUDE_CODE_PERSISTENT_DEFAULT_V1;
  if (!isCodex && !isClaude) return undefined;
  const acquire = isCodex
    ? relay.installedCodexSeal?.bind(relay)
    : relay.installedClaudeCodeSeal?.bind(relay);
  const unavailable = isCodex
    ? "WORKER_CODEX_PREFLIGHT_UNAVAILABLE"
    : "WORKER_CLAUDE_CODE_PREFLIGHT_UNAVAILABLE";
  const failed = isCodex
    ? "WORKER_CODEX_PREFLIGHT_FAILED"
    : "WORKER_CLAUDE_CODE_PREFLIGHT_FAILED";
  if (acquire === undefined) throw new HostWorkerExecutionError(unavailable);
  try {
    const seal = Uint8Array.from(await acquire());
    if (isCodex) {
      decodeInstalledCodexSeal(seal);
      return {
        seal,
        providerSeal: {
          ...utilities.installedProviderSealForLaunchProfile(
            launchProfile,
            installedCodexSealSha256(seal),
          ),
          seal,
        },
      };
    }
    decodeInstalledClaudeCodeSeal(seal);
    return {
      seal,
      providerSeal: {
        ...utilities.installedProviderSealForLaunchProfile(
          launchProfile,
          installedClaudeCodeSealSha256(seal),
        ),
        seal,
      },
    };
  } catch (error) {
    if (isClaude && error instanceof Error && error.message === unavailable) {
      throw new HostWorkerExecutionError(unavailable);
    }
    throw new HostWorkerExecutionError(failed, { cause: error });
  }
}
