import { describe, expect, test } from "bun:test";
import { InstalledCodexPreflightError } from "./installed-codex-preflight.ts";
import { InstalledCodexSealError } from "./installed-codex-seal.ts";
import { CodexAppServerError } from "./x-codex-app-server-adapter-misc.ts";
import { CodexCompatibilityObservationError } from "./codex-compatibility-observation.ts";
import { VerifiedCodexDiscoveryError } from "./verified-codex-discovery.ts";
import { installedCodexPreflightFailureExitCode } from "./installed-codex-preflight-failure.ts";
import { codexCompatibilityPinMismatch } from "./codex-app-server-transport-discovery.ts";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";

describe("installed Codex preflight failure exit projection", () => {
  test("uses deepest recognized cause and keeps ordinary mode exit one", () => {
    const native = new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SPAWN_FAILED");
    const nativeCause = Object.assign(new Error("hidden"), { code: "SPAWN_FAILED" });
    const wrapped = new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", { cause: native });
    expect(installedCodexPreflightFailureExitCode(wrapped)).toBe(142);
    expect(installedCodexPreflightFailureExitCode(native)).toBe(142);
    expect(installedCodexPreflightFailureExitCode(
      new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_FAILED", { cause: nativeCause }),
    )).toBe(151);
    expect(installedCodexPreflightFailureExitCode(
      new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", { cause: new Error("unknown") }),
    )).toBe(155);
    expect(installedCodexPreflightFailureExitCode(new Error("native SPAWN_FAILED"))).toBe(1);
  });

  test("distinguishes audited error classes and never leaks unsupported details", () => {
    const errors: Error[] = [
      new InstalledCodexPreflightError("PREFLIGHT_SCHEMA_DIGEST_INVALID"),
      new InstalledCodexSealError("SEAL_CDHASH_INVALID"),
      new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED"),
      new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED"),
      new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_ADDON_MALFORMED"),
    ];
    for (const error of errors) {
      const code = installedCodexPreflightFailureExitCode(error);
      expect(code).toBeGreaterThan(1);
      expect(code).toBeLessThanOrEqual(255);
    }
  });

  test("projects only the three typed pin mismatches", () => {
    const base = {
      version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
      schemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256,
      v2SchemaSha256: CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256,
      requestMethods: new Set<string>(), notificationMethods: new Set<string>(),
    };
    const cases = [
      [{ ...base, version: "wrong" }, 178],
      [{ ...base, schemaSha256: "wrong" }, 179],
      [{ ...base, v2SchemaSha256: "wrong" }, 180],
    ] as const;
    for (const [observation, expected] of cases) {
      const reason = codexCompatibilityPinMismatch(observation);
      expect(reason).toBe(expected === 178 ? "VERSION_PIN_MISMATCH" : expected === 179 ? "SCHEMA_PIN_MISMATCH" : "V2_SCHEMA_PIN_MISMATCH");
      const error = new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", {
        cause: new CodexCompatibilityObservationError(reason!),
      });
      expect(installedCodexPreflightFailureExitCode(error)).toBe(expected);
    }
    expect(codexCompatibilityPinMismatch(base)).toBeUndefined();
    expect(codexCompatibilityPinMismatch({ ...base, version: "wrong", schemaSha256: "wrong", v2SchemaSha256: "wrong" })).toBe("VERSION_PIN_MISMATCH");
    expect(codexCompatibilityPinMismatch({ ...base, schemaSha256: "wrong", v2SchemaSha256: "wrong" })).toBe("SCHEMA_PIN_MISMATCH");
    for (const reason of ["VERSION_PIN_MISMATCH", "SCHEMA_PIN_MISMATCH", "V2_SCHEMA_PIN_MISMATCH"] as const) {
      expect(installedCodexPreflightFailureExitCode(new CodexCompatibilityObservationError(reason))).toBe(
        reason === "VERSION_PIN_MISMATCH" ? 178 : reason === "SCHEMA_PIN_MISMATCH" ? 179 : 180,
      );
      expect(installedCodexPreflightFailureExitCode(new Error(reason))).not.toBe(178);
      expect(installedCodexPreflightFailureExitCode(Object.assign(new Error("hidden"), { code: reason }))).toBe(1);
      expect(installedCodexPreflightFailureExitCode(new CodexAppServerError(reason))).toBe(1);
    }
    const unknown = new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
    expect(installedCodexPreflightFailureExitCode(new CodexAppServerError(
      "HARNESS_VERSION_UNSUPPORTED", { cause: unknown },
    ))).toBe(132);
  });

  test("handles unknown, prototype, getter, cycle, and depth safely", () => {
    expect(installedCodexPreflightFailureExitCode(new Error("x"))).toBe(1);
    expect(installedCodexPreflightFailureExitCode(Object.create({ code: "SPAWN_FAILED" }))).toBe(1);
    const cycle = new Error("cycle");
    Object.defineProperty(cycle, "cause", { value: cycle });
    expect(installedCodexPreflightFailureExitCode(cycle)).toBe(1);
    const getter = new Error("getter");
    Object.defineProperty(getter, "cause", { get() { throw new Error("no"); } });
    expect(installedCodexPreflightFailureExitCode(getter)).toBe(1);
    const wrappedGetter = new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
    Object.defineProperty(wrappedGetter, "cause", { get() { throw new Error("no"); } });
    expect(installedCodexPreflightFailureExitCode(wrappedGetter)).toBe(1);
    const codeGetter = new InstalledCodexPreflightError("PREFLIGHT_VERSION_INVALID");
    Object.defineProperty(codeGetter, "code", { get() { throw new Error("no"); } });
    expect(installedCodexPreflightFailureExitCode(codeGetter)).toBe(1);
    const depth = new Error("depth");
    let cursor: Error = depth;
    for (let index = 0; index < 8; index += 1) {
      const next = new Error(`layer-${index}`);
      Object.defineProperty(cursor, "cause", { value: next });
      cursor = next;
    }
    Object.defineProperty(cursor, "cause", {
      value: new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SPAWN_FAILED"),
    });
    expect(installedCodexPreflightFailureExitCode(depth)).toBe(1);
    expect(installedCodexPreflightFailureExitCode(Object.assign(
      new InstalledCodexPreflightError("PREFLIGHT_VERSION_INVALID"),
      { constructor: "spoof" },
    ))).toBe(122);
  });

  test("keeps non-preflight entrypoint failures at exit one", () => {
    const result = Bun.spawnSync([
      process.execPath,
      "worker/src/production-entrypoint.ts",
      "--not-a-production-command",
    ], { cwd: process.cwd(), stderr: "pipe", stdout: "ignore" });
    expect(result.exitCode).toBe(1);
  });
});
