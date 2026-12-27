import {
  formatSealedCdhashHex,
  formatSealedUint64,
  InstalledCodexSealError,
  parseSealedCdhashHex,
  parseSealedUint64,
} from "./installed-codex-seal.ts";

export const INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX =
  "7e196c962fe4fb0cd70b2dff527a64ad614ce005";

export const INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT = Object.freeze({
  cdhashHex: "SPACES_CLAUDE_CODE_SEALED_CDHASH_HEX",
  device: "SPACES_CLAUDE_CODE_SEALED_DEVICE",
  inode: "SPACES_CLAUDE_CODE_SEALED_INODE",
  size: "SPACES_CLAUDE_CODE_SEALED_SIZE",
  modificationSeconds: "SPACES_CLAUDE_CODE_SEALED_MTIME_SECONDS",
  modificationNanoseconds: "SPACES_CLAUDE_CODE_SEALED_MTIME_NANOSECONDS",
} as const);

const SEAL_NAMES = Object.freeze(
  Object.values(INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT),
) as readonly string[];

export interface InstalledClaudeCodeSealedIdentity {
  readonly cdhash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationSeconds: bigint;
  readonly modificationNanoseconds: bigint;
}

export function readInstalledClaudeCodeSealFromEnvironment(
  environment: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): InstalledClaudeCodeSealedIdentity {
  const names = INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT;
  const present = SEAL_NAMES.filter((name) => environment[name] !== undefined);
  if (present.length === 0) throw new InstalledCodexSealError("SEAL_ABSENT");
  if (present.length !== SEAL_NAMES.length) throw new InstalledCodexSealError("SEAL_INCOMPLETE");
  const cdhash = parseSealedCdhashHex(environment[names.cdhashHex]);
  if (formatSealedCdhashHex(cdhash) !== INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX) {
    throw new InstalledCodexSealError("SEAL_CDHASH_NOT_PINNED");
  }
  const modificationNanoseconds = parseSealedUint64(
    environment[names.modificationNanoseconds],
    "SEAL_MTIME_NANOSECONDS_INVALID",
  );
  if (modificationNanoseconds >= 1_000_000_000n) {
    throw new InstalledCodexSealError("SEAL_MTIME_NANOSECONDS_INVALID");
  }
  return Object.freeze({
    cdhash,
    device: parseSealedUint64(environment[names.device], "SEAL_DEVICE_INVALID"),
    inode: parseSealedUint64(environment[names.inode], "SEAL_INODE_INVALID"),
    size: parseSealedUint64(environment[names.size], "SEAL_SIZE_INVALID"),
    modificationSeconds: parseSealedUint64(
      environment[names.modificationSeconds],
      "SEAL_MTIME_SECONDS_INVALID",
    ),
    modificationNanoseconds,
  });
}

export function installedClaudeCodeSealEnvironment(
  identity: InstalledClaudeCodeSealedIdentity,
): Record<string, string> {
  const names = INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT;
  return {
    [names.cdhashHex]: formatSealedCdhashHex(identity.cdhash),
    [names.device]: formatSealedUint64(identity.device),
    [names.inode]: formatSealedUint64(identity.inode),
    [names.size]: formatSealedUint64(identity.size),
    [names.modificationSeconds]: formatSealedUint64(identity.modificationSeconds),
    [names.modificationNanoseconds]: formatSealedUint64(identity.modificationNanoseconds),
  };
}

export function withoutInstalledClaudeCodeSealEnvironment<
  T extends Record<string, string | undefined>,
>(environment: T): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...environment };
  for (const name of SEAL_NAMES) delete copy[name];
  return copy;
}
