import { encodeInstalledCodexSeal, installedCodexSealSha256 } from "../../shared/ts/installed-codex-seal.ts";
import { INSTALLED_CODEX_EXECUTABLE_PATH } from "../../shared/ts/installed-codex-profile.ts";
import { hostedCodexExecutablePreflightFromNativeEvidence } from "./hosted-codex-execution-policy.ts";
import type { NativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";
import type { NativeHostedCodexActivationBridge } from "./native-hosted-codex-activation.ts";

/** Performs a fresh op19 read and accepts it only when it is byte-for-byte the admitted target. */
export function revalidateNativeHostedCodexActivation(options: {
  readonly bridge: NativeHostedCodexActivationBridge;
  readonly admitted: NativeHostedCodexActivation;
}): boolean {
  const evidence = options.bridge.codexPreflight?.();
  if (evidence === undefined || evidence.canonicalExecutablePath !== INSTALLED_CODEX_EXECUTABLE_PATH || evidence.size <= 0n) return false;
  try {
    const preflight = hostedCodexExecutablePreflightFromNativeEvidence({
      signature: { canonicalExecutablePath: evidence.canonicalExecutablePath, signingIdentifier: evidence.signingIdentifier, teamIdentifier: evidence.teamIdentifier, hardenedRuntime: evidence.hardenedRuntime },
      discovery: { canonicalExecutablePath: evidence.canonicalExecutablePath, version: evidence.version, schemaSha256: Buffer.from(evidence.schemaSha256).toString("hex"), v2SchemaSha256: Buffer.from(evidence.v2SchemaSha256).toString("hex") },
    });
    const seal = encodeInstalledCodexSeal({ cdHash: Uint8Array.from(evidence.cdHash), device: evidence.device, inode: evidence.inode, size: evidence.size, modificationTimeSeconds: evidence.modificationTimeSeconds, modificationTimeNanoseconds: BigInt(evidence.modificationTimeNanoseconds) });
    const sealSha256 = installedCodexSealSha256(seal);
    return sameBytes(seal, options.admitted.installedCodexSeal) &&
      sameBytes(sealSha256, options.admitted.installedCodexSealSha256) &&
      JSON.stringify(preflight) === JSON.stringify(options.admitted.executablePreflight);
  } catch {
    return false;
  }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
