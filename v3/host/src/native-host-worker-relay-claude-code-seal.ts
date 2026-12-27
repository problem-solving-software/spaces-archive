import { decodeInstalledClaudeCodeSeal, encodeInstalledClaudeCodeSeal } from "../../shared/ts/installed-claude-code-seal.ts";
import type { NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";

export function installedClaudeCodeSealFromEvidence(evidence: NativeHostClaudeCodePreflightEvidence): Uint8Array {
  const seal = encodeInstalledClaudeCodeSeal({ cdHash: Uint8Array.from(evidence.cdHash), device: evidence.device, inode: evidence.inode, size: evidence.size, modificationTimeSeconds: evidence.modificationTimeSeconds, modificationTimeNanoseconds: BigInt(evidence.modificationTimeNanoseconds) });
  decodeInstalledClaudeCodeSeal(seal);
  return seal;
}

export function copyInstalledClaudeCodeSeal(seal: Uint8Array<ArrayBufferLike>): Uint8Array {
  decodeInstalledClaudeCodeSeal(seal);
  return Uint8Array.from(seal);
}

export function installedClaudeCodeSealFromBridge(
  preflight: (() => NativeHostClaudeCodePreflightEvidence) | undefined,
  admitted: Uint8Array | undefined,
): Uint8Array {
  if (admitted !== undefined) return Uint8Array.from(admitted);
  if (preflight === undefined) throw new Error("WORKER_CLAUDE_CODE_PREFLIGHT_UNAVAILABLE");
  try { return installedClaudeCodeSealFromEvidence(preflight()); }
  catch (error) { throw new Error("WORKER_CLAUDE_CODE_PREFLIGHT_FAILED", { cause: error }); }
}
