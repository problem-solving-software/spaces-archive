/**
 * The test-only wrapper around the provider-turn cleanup entrypoint.
 *
 * Cleanup now drives the installed Codex through the verified native spawn, so
 * the real entrypoint requires an addon that only exists on a signed host with
 * the native half built. The protocol behaviour these tests care about — what
 * the reader does with a duplicate turn, a missing `completedAt`, an EOF — has
 * nothing to do with that addon, and making those tests unrunnable off a
 * signed host would trade real coverage for nothing.
 *
 * So this wrapper substitutes the transport, and *only* the transport. It
 * cannot name the executable, because the entrypoint resolves that from a
 * pinned constant and never accepts one; it cannot relax the forbidden
 * -environment check, the frame bound, the canonical-encoding check, or the
 * single-frame write, because those all still run in the real entrypoint.
 *
 * The override is installed before importing the entrypoint, because the
 * entrypoint dispatches as soon as it is loaded.
 *
 * Because this file lives under `worker/fixtures/`, it is never part of the
 * shipped payload and production has no import path to it.
 */

import {
  setProviderTurnCleanupExecutableForTests,
  setProviderTurnCleanupTransportForTests,
} from "../src/production-entrypoint-support.ts";
import { writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createFixtureCodexTransport } from "../src/verified-codex-transport.ts";

const fixture = new URL("./codex-provider-cleanup-fixture.ts", import.meta.url);
const mode = process.argv[2] ?? "completed";

/**
 * A real executable standing in for the provider binary.
 *
 * It forwards to the fixture in the same mode, and it is what the transport
 * below launches. Because it lives under `TMPDIR` — the per-run temporary
 * root the test creates — the fixture's command line carries that root, which
 * is how the test attributes a leaked provider process to its own run rather
 * than to a sibling clone running the same file.
 */
const shim = join(process.env.TMPDIR ?? "/tmp", `spaces-cleanup-shim-${process.pid}`);
writeFileSync(
  shim,
  `#!${process.execPath}\n` +
    `process.argv.splice(2, 0, ${JSON.stringify(mode)});\n` +
    `await import(${JSON.stringify(fixture.href)});\n`,
  { mode: 0o700 },
);
chmodSync(shim, 0o700);
setProviderTurnCleanupExecutableForTests(shim);

setProviderTurnCleanupTransportForTests((providerHome) =>
  createFixtureCodexTransport(() =>
    Bun.spawn([shim], {
      cwd: providerHome,
      env: {
        HOME: providerHome,
        CODEX_HOME: `${providerHome}/.codex`,
        PATH: "/usr/bin:/bin",
        TMPDIR: process.env.TMPDIR ?? "/tmp",
        LANG: "C",
        LC_ALL: "C",
        NO_COLOR: "1",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
  )
);

// The entrypoint dispatches on import and owns the error contract and exit
// status, so this wrapper deliberately does nothing after handing it argv.
//
// `argv[1]` is set to the entrypoint's own path because `main` distinguishes
// "run directly" from "run as a payload" by comparing it against
// `import.meta.path`; leaving this wrapper's path there would make it take the
// other branch and reject the flag.
const entrypoint = new URL("../src/production-entrypoint.ts", import.meta.url).pathname;
process.argv = [process.argv[0]!, entrypoint, "--provider-turn-cleanup"];
await import("../src/production-entrypoint.ts");
