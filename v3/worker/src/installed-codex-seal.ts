/**
 * The sealed identity as it crosses the broker/Worker boundary.
 *
 * Task3B's operation 17 already carries exactly six fields that name one file
 * and one signed code object. Task3C's job is to get those same six fields to
 * the two places that actually launch the provider — a persistent execution
 * turn and the cleanup read that settles one — without either of them
 * re-deriving anything from disk.
 *
 * Re-deriving is the failure this module exists to prevent. A Worker that
 * stats the binary and seals what it finds proves only that the file is
 * self-consistent; it would happily seal an attacker's replacement. The seal
 * has to be *the Host's*, authored by the broker at admission time and carried
 * down intact, so the addon's live comparison is against what the Host
 * approved rather than against whatever is on disk at spawn time.
 *
 * Hence: parse, never measure. The six values arrive as strings in a closed
 * private environment and are parsed exactly. `BigInt` rather than `Number` is
 * load-bearing — `st_ino` and `st_size` are genuine uint64s, and an inode
 * above 2^53 silently rounds through a double. A seal that rounds is a seal
 * that matches a file it was not measured from.
 */

/** The exact width of the code directory hash prefix the Host seals. */
export const INSTALLED_CODEX_CDHASH_BYTES = 20;

/**
 * The closed private environment carrying the seal.
 *
 * Private in the sense that matters: these names are Worker authority, never
 * public protocol and never forwarded to the Codex child. The addon receives
 * the parsed values as arguments; the child receives a fixed environment that
 * contains none of these keys.
 */
export const INSTALLED_CODEX_SEAL_ENVIRONMENT = Object.freeze({
  cdhashHex: "SPACES_CODEX_SEALED_CDHASH_HEX",
  device: "SPACES_CODEX_SEALED_DEVICE",
  inode: "SPACES_CODEX_SEALED_INODE",
  size: "SPACES_CODEX_SEALED_SIZE",
  modificationSeconds: "SPACES_CODEX_SEALED_MTIME_SECONDS",
  modificationNanoseconds: "SPACES_CODEX_SEALED_MTIME_NANOSECONDS",
} as const);

/** Every private seal key, for the guards that must refuse or strip them. */
export const INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES = Object.freeze(
  Object.values(INSTALLED_CODEX_SEAL_ENVIRONMENT),
) as readonly string[];

/**
 * Raised when the seal cannot be recovered exactly as the Host authored it.
 *
 * There is no degraded mode. A seal that is absent, malformed, or lossy means
 * the Worker cannot prove which image the Host approved, and a provider is not
 * started on a guess.
 */
export class InstalledCodexSealError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "InstalledCodexSealError";
  }
}

/**
 * The six sealed fields, exactly.
 *
 * `bigint` for all five numeric facts so an arbitrary uint64 survives the trip.
 * The CDHash is a copied `Uint8Array` rather than a reference, so a caller
 * cannot mutate a seal after it has been admitted.
 */
export interface InstalledCodexSealedIdentity {
  readonly cdhash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationSeconds: bigint;
  readonly modificationNanoseconds: bigint;
}

const UINT64_MAXIMUM = (1n << 64n) - 1n;

/**
 * The exclusive upper bound on the sub-second half of a modification time.
 *
 * A nanosecond field at or above one second is not a large timestamp — it is a value that could
 * never have come from `stat`, so it means the seal was assembled by something other than the
 * measurement it claims to be. The Host's wire encoder rejects it at the same bound, and both
 * ends must agree: a value one side accepts and the other refuses is a seal that verifies in
 * one place and fails in the other.
 */
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

/**
 * Parses one strict decimal uint64.
 *
 * Strict means strict: digits only, no sign, no whitespace, no `0x`, no
 * exponent, and no leading zeros beyond `"0"` itself. `BigInt()` alone accepts
 * several of those, and each accepted variant is a second spelling of a value
 * that must have exactly one — two spellings of the same seal would let a
 * mismatch pass a string comparison somewhere downstream.
 */
export function parseSealedUint64(value: string | undefined, code: string): bigint {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new InstalledCodexSealError(code);
  }
  const parsed = BigInt(value);
  if (parsed > UINT64_MAXIMUM) throw new InstalledCodexSealError(code);
  return parsed;
}

/** Renders one uint64 back to the exact decimal spelling the parser accepts. */
export function formatSealedUint64(value: bigint): string {
  if (typeof value !== "bigint" || value < 0n || value > UINT64_MAXIMUM) {
    throw new InstalledCodexSealError("SEAL_FIELD_INVALID");
  }
  return value.toString(10);
}

/**
 * Parses the exact 40-character canonical lowercase CDHash.
 *
 * Lowercase only, and exactly forty characters. Accepting uppercase would give
 * the same digest two spellings; accepting a short string would compare a
 * prefix.
 */
export function parseSealedCdhashHex(value: string | undefined): Uint8Array {
  if (
    typeof value !== "string" ||
    !new RegExp(`^[0-9a-f]{${INSTALLED_CODEX_CDHASH_BYTES * 2}}$`).test(value)
  ) {
    throw new InstalledCodexSealError("SEAL_CDHASH_INVALID");
  }
  const bytes = new Uint8Array(INSTALLED_CODEX_CDHASH_BYTES);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Renders a CDHash back to the exact canonical lowercase spelling. */
export function formatSealedCdhashHex(cdhash: Uint8Array): string {
  if (
    !(cdhash instanceof Uint8Array) ||
    cdhash.byteLength !== INSTALLED_CODEX_CDHASH_BYTES
  ) {
    throw new InstalledCodexSealError("SEAL_CDHASH_INVALID");
  }
  let hex = "";
  for (const byte of cdhash) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Recovers the seal the broker authored, from a private environment.
 *
 * Reads a supplied record rather than `process.env` directly so the cleanup
 * child and the persistent runtime can both be proven to see byte-identical
 * values. All six keys are required together: a partial seal is a
 * configuration error, not something to fill in from disk.
 */
export function readInstalledCodexSealFromEnvironment(
  environment: Record<string, string | undefined> = process.env as Record<
    string,
    string | undefined
  >,
): InstalledCodexSealedIdentity {
  const names = INSTALLED_CODEX_SEAL_ENVIRONMENT;
  const present = INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES.filter(
    (name) => environment[name] !== undefined,
  );
  if (present.length === 0) throw new InstalledCodexSealError("SEAL_ABSENT");
  if (present.length !== INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES.length) {
    throw new InstalledCodexSealError("SEAL_INCOMPLETE");
  }
  const modificationNanoseconds = parseSealedUint64(
    environment[names.modificationNanoseconds],
    "SEAL_MTIME_NANOSECONDS_INVALID",
  );
  // The same bound the Host's wire encoder applies. Checked here rather than trusted from
  // upstream: this reader is the Worker's own boundary, and a seal that only one end validates
  // is a seal neither end can rely on.
  if (modificationNanoseconds >= NANOSECONDS_PER_SECOND) {
    throw new InstalledCodexSealError("SEAL_MTIME_NANOSECONDS_INVALID");
  }
  return Object.freeze({
    cdhash: parseSealedCdhashHex(environment[names.cdhashHex]),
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

/**
 * Converts the Host's wire seal into the Worker's sealed identity, losslessly.
 *
 * Two shapes exist because the two ends need different things: the Host encodes sixty exact
 * bytes for the wire and its digest, while the Worker parses six environment strings. Merging
 * them would drag the wire encoder into the Worker, which has no business holding one.
 *
 * What must not exist is a *silent* relationship between them. The field names differ
 * (`cdHash` against `cdhash`, `modificationTimeSeconds` against `modificationSeconds`), so a
 * structural assignment would compile into `undefined` rather than fail — and an `undefined`
 * inode compares equal to nothing, which is a seal that never matches and a provider that
 * never starts. Naming the mapping here makes the correspondence explicit and testable: this
 * function is the single declared bridge, and a cross-language vector test pins it.
 */
export function installedCodexSealedIdentityFromWireSeal(seal: {
  readonly cdHash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationTimeSeconds: bigint;
  readonly modificationTimeNanoseconds: bigint;
}): InstalledCodexSealedIdentity {
  if (
    !(seal.cdHash instanceof Uint8Array) ||
    seal.cdHash.byteLength !== INSTALLED_CODEX_CDHASH_BYTES
  ) {
    throw new InstalledCodexSealError("SEAL_CDHASH_INVALID");
  }
  if (
    seal.modificationTimeNanoseconds < 0n ||
    seal.modificationTimeNanoseconds >= NANOSECONDS_PER_SECOND
  ) {
    throw new InstalledCodexSealError("SEAL_MTIME_NANOSECONDS_INVALID");
  }
  for (const value of [
    seal.device,
    seal.inode,
    seal.size,
    seal.modificationTimeSeconds,
  ]) {
    if (typeof value !== "bigint" || value < 0n || value > UINT64_MAXIMUM) {
      throw new InstalledCodexSealError("SEAL_FIELD_INVALID");
    }
  }
  return Object.freeze({
    // Copied, so the wire seal and the Worker's identity cannot alias one mutable buffer.
    cdhash: Uint8Array.from(seal.cdHash),
    device: seal.device,
    inode: seal.inode,
    size: seal.size,
    modificationSeconds: seal.modificationTimeSeconds,
    modificationNanoseconds: seal.modificationTimeNanoseconds,
  });
}

/**
 * Renders a seal back into the private environment shape.
 *
 * The inverse of the reader, and deliberately the only way this Worker builds
 * those keys: a round trip through here is what lets a test prove execution
 * and cleanup observe byte-identical identity.
 */
export function installedCodexSealEnvironment(
  identity: InstalledCodexSealedIdentity,
): Record<string, string> {
  const names = INSTALLED_CODEX_SEAL_ENVIRONMENT;
  return {
    [names.cdhashHex]: formatSealedCdhashHex(identity.cdhash),
    [names.device]: formatSealedUint64(identity.device),
    [names.inode]: formatSealedUint64(identity.inode),
    [names.size]: formatSealedUint64(identity.size),
    [names.modificationSeconds]: formatSealedUint64(identity.modificationSeconds),
    [names.modificationNanoseconds]: formatSealedUint64(
      identity.modificationNanoseconds,
    ),
  };
}

/** Compares two seals field by field, with no tolerance anywhere. */
export function installedCodexSealsAreIdentical(
  left: InstalledCodexSealedIdentity,
  right: InstalledCodexSealedIdentity,
): boolean {
  if (left.cdhash.byteLength !== right.cdhash.byteLength) return false;
  for (let index = 0; index < left.cdhash.byteLength; index += 1) {
    if (left.cdhash[index] !== right.cdhash[index]) return false;
  }
  return left.device === right.device && left.inode === right.inode &&
    left.size === right.size &&
    left.modificationSeconds === right.modificationSeconds &&
    left.modificationNanoseconds === right.modificationNanoseconds;
}

/**
 * Strips every private seal key from an environment bound for a child.
 *
 * The Codex child gets a fixed environment built by the addon, so in the
 * production path this has nothing to remove. It exists for the paths that
 * build an environment in TypeScript, where the rule "Worker authority never
 * reaches the provider" has to be enforced rather than assumed.
 */
export function withoutInstalledCodexSealEnvironment<
  T extends Record<string, string | undefined>,
>(environment: T): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...environment };
  for (const name of INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES) delete copy[name];
  return copy;
}
