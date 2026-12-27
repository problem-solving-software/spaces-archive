/**
 * The test-only wrapper around the closed preflight entrypoint.
 *
 * It exists so the default subprocess tests can be hermetic — they must not
 * depend on a real Codex installation, on the network, or on the developer's
 * `~/.codex` — while still exercising the real entrypoint: the same forbidden
 * -environment check, the same frame bound, the same descriptor handling, and
 * the same single-frame write.
 *
 * The seam it injects is discovery, and *only* discovery. It cannot name the
 * executable, because `installedCodexPreflightMain` does not accept one; the
 * wrapper therefore asserts that the executable the entrypoint hands to the
 * substituted discovery is exactly the fixed production path. That assertion
 * is the point of the wrapper: it proves the hermetic tests are not quietly
 * testing a redirected binary.
 *
 * Because this file lives under `worker/fixtures/`, it is never part of the
 * shipped payload and production has no import path to it.
 */

import {
  INSTALLED_CODEX_PREFLIGHT_EXECUTABLE,
  installedCodexPreflightMain,
  InstalledCodexPreflightError,
} from "../src/installed-codex-preflight.ts";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";

const mode = process.argv[2] ?? "observed";

/**
 * Mirrors the production entrypoint's top-level error contract exactly: one
 * error code on stderr and exit status 1, never a stack trace. Without this
 * the wrapper would report failures in a different shape than production and
 * the hermetic tests would be asserting the fixture's behaviour rather than
 * the entrypoint's.
 */
try {
  await runWrapper();
} catch (error) {
  const code = error instanceof InstalledCodexPreflightError
    ? error.code
    : "WORKER_RUNTIME_INTERNAL";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
}

async function runWrapper(): Promise<void> {
  await installedCodexPreflightMain(async (options) => {
    // The executable is fixed by the entrypoint, never by this wrapper. If the
    // entrypoint ever grew a path override, this check would fail loudly
    // rather than let a redirected probe masquerade as evidence.
    if (options.executable !== INSTALLED_CODEX_PREFLIGHT_EXECUTABLE) {
      process.stderr.write("PREFLIGHT_FIXTURE_EXECUTABLE_UNEXPECTED\n");
      process.exit(97);
    }
    // The isolated HOME must be the probe's cwd and must be credential-free.
    if (options.cwd !== options.environment.HOME) {
      process.stderr.write("PREFLIGHT_FIXTURE_HOME_UNEXPECTED\n");
      process.exit(96);
    }
    if (mode === "discovery-failure") {
      throw new Error("fixture discovery failure");
    }
    if (mode === "oversize-version") {
      return {
        version: "v".repeat(257),
        schemaSha256: "a".repeat(64),
        v2SchemaSha256: "b".repeat(64),
      };
    }
    return {
      version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
      schemaSha256: "a".repeat(64),
      v2SchemaSha256: "b".repeat(64),
    };
  });
}
