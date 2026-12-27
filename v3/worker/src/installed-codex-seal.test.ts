/**
 * Proves the Host's sealed identity survives the trip to both launching paths
 * exactly, and that nothing on the way can quietly substitute a value.
 *
 * The interesting cases here are not "does a happy path round-trip" but the
 * two ways a seal stops being the Host's: a numeric field that loses precision
 * because it went through a double, and a Worker that fills in a missing field
 * from the file in front of it.
 */

import { describe, expect, test } from "bun:test";
import {
  formatSealedCdhashHex,
  formatSealedUint64,
  INSTALLED_CODEX_SEAL_ENVIRONMENT,
  INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES,
  installedCodexSealEnvironment,
  InstalledCodexSealError,
  installedCodexSealsAreIdentical,
  parseSealedCdhashHex,
  parseSealedUint64,
  installedCodexSealedIdentityFromWireSeal,
  readInstalledCodexSealFromEnvironment,
  withoutInstalledCodexSealEnvironment,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import {
  decodeInstalledCodexSeal,
  encodeInstalledCodexSeal,
  type InstalledCodexSeal,
} from "../../shared/ts/installed-codex-seal.ts";

const cdhashHex = "0123456789abcdef0123456789abcdef01234567";

/** A seal whose numeric fields are deliberately beyond exact double range. */
function hugeSeal(): Record<string, string> {
  return {
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.cdhashHex]: cdhashHex,
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.device]: "18446744073709551615",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.inode]: "9007199254740993",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.size]: "9007199254740995",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationSeconds]: "9007199254740997",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationNanoseconds]: "999999999",
  };
}

describe("installed Codex seal", () => {
  test("carries arbitrary uint64 fields losslessly", () => {
    const environment = hugeSeal();
    const seal = readInstalledCodexSealFromEnvironment(environment);

    // The precise point: these values are not representable as doubles, so a
    // Number-based parser would round them and still look plausible.
    expect(seal.inode).toBe(9007199254740993n);
    expect(seal.size).toBe(9007199254740995n);
    expect(seal.modificationSeconds).toBe(9007199254740997n);
    expect(seal.device).toBe(18446744073709551615n);
    // Round-tripping through a double loses the low bit; the BigInt does not.
    expect(BigInt(Number(seal.inode))).toBe(9007199254740992n);
    expect(seal.inode).not.toBe(BigInt(Number(seal.inode)));
  });

  test("round-trips byte-identically through the private environment", () => {
    const environment = hugeSeal();
    const rendered = installedCodexSealEnvironment(
      readInstalledCodexSealFromEnvironment(environment),
    );
    expect(rendered).toEqual(environment);
  });

  test("execution and cleanup observe identical identity", () => {
    const authored = hugeSeal();
    // Two independent readers, as the two Worker processes are.
    const execution = readInstalledCodexSealFromEnvironment({ ...authored });
    const cleanup = readInstalledCodexSealFromEnvironment({ ...authored });
    expect(installedCodexSealsAreIdentical(execution, cleanup)).toBe(true);
    expect(installedCodexSealEnvironment(execution)).toEqual(
      installedCodexSealEnvironment(cleanup),
    );
  });

  test("a single differing field is not identical", () => {
    const base = readInstalledCodexSealFromEnvironment(hugeSeal());
    const drifted: InstalledCodexSealedIdentity = { ...base, inode: base.inode + 1n };
    expect(installedCodexSealsAreIdentical(base, drifted)).toBe(false);
  });

  test("refuses a partial seal rather than completing it from disk", () => {
    for (const name of INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES) {
      const environment = hugeSeal();
      delete environment[name];
      expect(() => readInstalledCodexSealFromEnvironment(environment)).toThrow(
        InstalledCodexSealError,
      );
    }
  });

  test("reports an absent seal distinctly from an incomplete one", () => {
    expect(() => readInstalledCodexSealFromEnvironment({})).toThrow("SEAL_ABSENT");
    const environment = hugeSeal();
    delete environment[INSTALLED_CODEX_SEAL_ENVIRONMENT.inode];
    expect(() => readInstalledCodexSealFromEnvironment(environment)).toThrow(
      "SEAL_INCOMPLETE",
    );
  });

  test("rejects every non-canonical uint64 spelling", () => {
    for (
      const spelling of [
        "", " 1", "1 ", "+1", "-1", "01", "0x10", "1e3", "1.0", "nan",
        "18446744073709551616", "١٢٣",
      ]
    ) {
      expect(() => parseSealedUint64(spelling, "SEAL_FIELD_INVALID")).toThrow(
        InstalledCodexSealError,
      );
    }
    expect(parseSealedUint64("0", "SEAL_FIELD_INVALID")).toBe(0n);
    expect(parseSealedUint64("18446744073709551615", "SEAL_FIELD_INVALID")).toBe(
      18446744073709551615n,
    );
  });

  test("rejects non-canonical CDHash spellings", () => {
    for (
      const spelling of [
        "", cdhashHex.toUpperCase(), cdhashHex.slice(0, 38), `${cdhashHex}00`,
        `0x${cdhashHex.slice(2)}`,
      ]
    ) {
      expect(() => parseSealedCdhashHex(spelling)).toThrow(InstalledCodexSealError);
    }
    expect(formatSealedCdhashHex(parseSealedCdhashHex(cdhashHex))).toBe(cdhashHex);
  });

  test("formats reject out-of-range values", () => {
    expect(() => formatSealedUint64(-1n)).toThrow(InstalledCodexSealError);
    expect(() => formatSealedUint64(1n << 64n)).toThrow(InstalledCodexSealError);
    expect(() => formatSealedCdhashHex(new Uint8Array(19))).toThrow(
      InstalledCodexSealError,
    );
  });

  test("never forwards private seal keys to a child environment", () => {
    const child = withoutInstalledCodexSealEnvironment({
      ...hugeSeal(),
      HOME: "/Users/example",
      PATH: "/usr/bin:/bin",
    });
    for (const name of INSTALLED_CODEX_SEAL_ENVIRONMENT_NAMES) {
      expect(name in child).toBe(false);
    }
    expect(child.HOME).toBe("/Users/example");
    expect(child.PATH).toBe("/usr/bin:/bin");
  });

  test("the seal copy cannot be mutated through its input", () => {
    const seal = readInstalledCodexSealFromEnvironment(hugeSeal());
    const first = seal.cdhash[0]!;
    expect(() => {
      (seal as { cdhash: Uint8Array }).cdhash = new Uint8Array(20);
    }).toThrow();
    expect(seal.cdhash[0]).toBe(first);
  });

  test("rejects a nanosecond field at or above one second", () => {
    // A sub-second field that is not sub-second cannot have come from `stat`, so it means the
    // seal was assembled rather than measured. The Host's wire encoder refuses the same value,
    // and both ends must agree: one that accepts what the other rejects verifies in one place
    // and fails in the other.
    for (const nanoseconds of ["1000000000", "1000000001", "18446744073709551615"]) {
      expect(() =>
        readInstalledCodexSealFromEnvironment({
          ...hugeSeal(),
          [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationNanoseconds]: nanoseconds,
        })
      ).toThrow(InstalledCodexSealError);
    }
    // The boundary itself is admissible.
    expect(
      readInstalledCodexSealFromEnvironment({
        ...hugeSeal(),
        [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationNanoseconds]: "999999999",
      }).modificationNanoseconds,
    ).toBe(999_999_999n);
  });
});

/**
 * The declared bridge between the Host's wire seal and the Worker's identity.
 *
 * Two shapes exist for good reason, but nothing structural connects them: the field names
 * differ, so a plain assignment would compile and yield `undefined` for half the seal. An
 * `undefined` inode compares equal to nothing, which is a provider that silently never starts.
 * These tests pin the correspondence so a rename on either side fails here rather than in
 * production.
 */
describe("wire seal to Worker identity", () => {
  test("carries all six fields through a decode-encode round trip exactly", () => {
    // Values deliberately beyond exact double range: a conversion that went through a `number`
    // would land on a neighbouring integer and still look plausible.
    const wire: InstalledCodexSeal = {
      cdHash: parseSealedCdhashHex(cdhashHex),
      device: 18_446_744_073_709_551_615n,
      inode: 9_007_199_254_740_993n,
      size: 9_007_199_254_740_995n,
      modificationTimeSeconds: 1_900_000_000n,
      modificationTimeNanoseconds: 123_456_789n,
    };

    // Through the Host's own encoder and back, so this is the exact 60-byte shape the wire
    // carries rather than a hand-built object.
    const identity = installedCodexSealedIdentityFromWireSeal(
      decodeInstalledCodexSeal(encodeInstalledCodexSeal(wire)),
    );

    expect(identity.cdhash).toEqual(wire.cdHash);
    expect(identity.device).toBe(wire.device);
    expect(identity.inode).toBe(wire.inode);
    expect(identity.size).toBe(wire.size);
    expect(identity.modificationSeconds).toBe(wire.modificationTimeSeconds);
    expect(identity.modificationNanoseconds).toBe(wire.modificationTimeNanoseconds);

    // And the Worker's environment round trip preserves the same values, so execution and
    // cleanup observe byte-identical identity.
    const recovered = readInstalledCodexSealFromEnvironment(
      installedCodexSealEnvironment(identity),
    );
    expect(installedCodexSealsAreIdentical(recovered, identity)).toBe(true);
  });

  test("refuses a wire seal the Host itself would not have encoded", () => {
    const base = {
      cdHash: parseSealedCdhashHex(cdhashHex),
      device: 1n,
      inode: 2n,
      size: 3n,
      modificationTimeSeconds: 4n,
      modificationTimeNanoseconds: 5n,
    };
    expect(() =>
      installedCodexSealedIdentityFromWireSeal({
        ...base,
        modificationTimeNanoseconds: 1_000_000_000n,
      })
    ).toThrow(InstalledCodexSealError);
    expect(() =>
      installedCodexSealedIdentityFromWireSeal({ ...base, cdHash: new Uint8Array(19) })
    ).toThrow(InstalledCodexSealError);
    expect(() =>
      installedCodexSealedIdentityFromWireSeal({ ...base, inode: -1n })
    ).toThrow(InstalledCodexSealError);
  });

  test("does not alias the wire seal's digest buffer", () => {
    const cdHash = parseSealedCdhashHex(cdhashHex);
    const identity = installedCodexSealedIdentityFromWireSeal({
      cdHash,
      device: 1n,
      inode: 2n,
      size: 3n,
      modificationTimeSeconds: 4n,
      modificationTimeNanoseconds: 5n,
    });
    const original = identity.cdhash[0]!;
    cdHash[0] = (cdHash[0]! ^ 0xff) & 0xff;
    // Mutating the wire buffer afterwards must not reach a seal already admitted.
    expect(identity.cdhash[0]).toBe(original);
  });
});
