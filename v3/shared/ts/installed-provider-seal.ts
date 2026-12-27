import { installedCodexSealSha256 } from "./installed-codex-seal.ts";
import { installedClaudeCodeSealSha256 } from "./installed-claude-code-seal.ts";
export { decodeInstalledCodexSeal } from "./installed-codex-seal.ts";
export { decodeInstalledClaudeCodeSeal } from "./installed-claude-code-seal.ts";

/** The provider binding carried with an admitted installed-image digest. */
export type InstalledProviderRef =
  | "openai.codex-app-server"
  | "anthropic.claude-code";

export interface InstalledProviderSeal {
  readonly provider: InstalledProviderRef;
  readonly sha256: Uint8Array;
  /** Private custody bytes retained by the ledger for restart cleanup. */
  readonly seal?: Uint8Array;
}

export function requireInstalledProviderSeal(
  value: InstalledProviderSeal,
): InstalledProviderSeal {
  if (
    value === null ||
    typeof value !== "object" ||
    (value.provider !== "openai.codex-app-server" &&
      value.provider !== "anthropic.claude-code") ||
    !(value.sha256 instanceof Uint8Array) ||
    value.sha256.byteLength !== 32
  ) {
    throw new Error("WORKER_PROVIDER_SEAL_BINDING_INVALID");
  }
  return {
    provider: value.provider,
    sha256: Uint8Array.from(value.sha256),
    ...(value.seal === undefined ? {} : { seal: Uint8Array.from(value.seal) }),
  };
}

export function sameInstalledProviderSeal(
  left: InstalledProviderSeal,
  right: InstalledProviderSeal,
): boolean {
  if (left.provider !== right.provider || left.sha256.byteLength !== right.sha256.byteLength) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.sha256.byteLength; index += 1) {
    difference |= (left.sha256[index] ?? 0) ^ (right.sha256[index] ?? 0);
  }
  return difference === 0;
}

export function installedProviderSealSha256(
  provider: InstalledProviderRef,
  encoded: Uint8Array,
): Uint8Array {
  if (provider === "anthropic.claude-code") {
    return installedClaudeCodeSealSha256(encoded);
  }
  return installedCodexSealSha256(encoded);
}
