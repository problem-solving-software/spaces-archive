import { execFileSync } from "node:child_process";
import { join } from "node:path";

export const WORKER_SPAWN_ADDON_SOURCE_NAMES = [
  "worker-spawn.c",
  "worker-spawn-image.c",
  "worker-spawn-claude-code.c",
  "worker-spawn-claude-local-account.c",
  "worker-spawn-codex-local-account.c",
  "worker-claude-installed-image-policy.c",
  "worker-installed-image-policy.c",
  "codex-discovery-custody.c",
  "codex-discovery-diagnostic-bridge.c",
  "worker-browser-listener.c",
] as const;

const XPC_SECURITY_DIRECTORY = "../../app/Packages/SpacesXPCSecurity/Sources/SpacesXPCSecurity";
const XPC_SECURITY_SOURCE_NAMES = [
  "AuthenticatedPeer.c",
  "BrowserHandoff.c",
  "EnrollmentAuthorizationURL.c",
  "ProviderProfile.c",
  "LocalProviderProfile.c",
  "LocalProviderRuntimeProfile.c",
] as const;

export function productionWorkerSpawnAddonSourceNames(source: string): string[] {
  return Array.from(source.matchAll(
    /^addon(?:_[a-z]+)*_source="worker\/native\/([^"\n]+)"$/gm,
  ), (match) => match[1]!);
}

export function buildWorkerSpawnTestAddon<T>(options: {
  readonly nativeDirectory: string;
  readonly modulePath: string;
  readonly defines?: readonly string[];
  readonly seam?: boolean;
}): T {
  execFileSync("clang", [
    "-arch", "arm64", "-bundle", "-undefined", "dynamic_lookup",
    "-fvisibility=hidden", "-Os",
    "-I", join(options.nativeDirectory, XPC_SECURITY_DIRECTORY, "include"),
    "-framework", "Security", "-framework", "CoreFoundation",
    "-lbsm",
    ...(options.seam === false ? [] : ["-DSPACES_WORKER_SPAWN_TEST_SEAM=1"]),
    ...(options.defines ?? []),
    "-o", options.modulePath,
    ...WORKER_SPAWN_ADDON_SOURCE_NAMES.map((source) => join(options.nativeDirectory, source)),
    ...XPC_SECURITY_SOURCE_NAMES.map((source) =>
      join(options.nativeDirectory, XPC_SECURITY_DIRECTORY, source)),
  ]);
  execFileSync("codesign", [
    "--force", "--sign", "-", "--timestamp=none", options.modulePath,
  ]);
  const addonModule: { exports: unknown } = { exports: {} };
  process.dlopen(addonModule, options.modulePath);
  return addonModule.exports as T;
}
