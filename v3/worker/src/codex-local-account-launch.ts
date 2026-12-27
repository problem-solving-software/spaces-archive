import {
  spawnVerifiedInstalledCodex,
  type VerifiedCodexChild,
  type VerifiedCodexSpawnOptions,
} from "./verified-codex-spawn.ts";
import {
  VerifiedProviderGeneration,
  type VerifiedCodexTransport,
} from "./verified-codex-transport.ts";

export interface ProviderGovernedCodexLaunchOptions extends VerifiedCodexSpawnOptions {
  readonly generation?: VerifiedProviderGeneration;
}

export function launchProviderGovernedCodex(
  options: ProviderGovernedCodexLaunchOptions,
): VerifiedCodexChild {
  options.generation?.admit();
  const child = spawnVerifiedInstalledCodex({ ...options, executionProfile: "provider_governed" });
  if (options.generation === undefined) return child;
  const generation = options.generation;
  generation.register(child);
  let disposed: Promise<void> | undefined;
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    get exited() { return child.exited; },
    interrupt: () => child.interrupt(),
    terminate: () => child.terminate(),
    dispose: () => disposed ??= child.dispose().finally(() => generation.release(child)),
  };
}

export function createProviderGovernedCodexTransport(
  options: ProviderGovernedCodexLaunchOptions,
): VerifiedCodexTransport {
  return { spawn: () => launchProviderGovernedCodex(options) };
}
