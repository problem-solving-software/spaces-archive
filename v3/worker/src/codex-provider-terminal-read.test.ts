import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  decodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import {
  type CodexProviderTerminalReadOptions,
  isolatedCodexEnvironment,
  readCodexProviderTurnTerminal,
} from "./codex-app-server-adapter.ts";
import { createFixtureCodexTransport } from "./verified-codex-transport.ts";

const fixture = new URL(
  "../fixtures/codex-provider-cleanup-fixture.ts",
  import.meta.url,
).pathname;
const homes: string[] = [];

afterEach(async () => {
  await Promise.all(homes.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
  expect(await fixtureProcessCount()).toBe(0);
});

describe("pinned Codex provider terminal reader", () => {
  test.each(["completed", "interrupted", "failed"] as const)(
    "emits only minimal exact evidence for %s",
    async (turnStatus) => {
      const result = await read(turnStatus);
      expect(decodeCodexProviderTerminalEvidence(result.evidence)).toEqual({
        schema: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
        providerSessionRef: "codex-thread",
        providerTurnRef: "codex-turn",
        turnStatus,
        completedAt: 1_720_000_000,
      });
      expect(new TextDecoder().decode(result.evidence)).not.toContain("must not enter evidence");
      expect(result).toMatchObject({ interruptSent: false, readAttempts: 1 });
    },
  );

  test("treats interrupt as a hint and rereads exact official terminal state", async () => {
    const result = await read("active-then-interrupted", {
      maximumReadAttempts: 2,
      readBackoffMs: 1,
    });
    expect(decodeCodexProviderTerminalEvidence(result.evidence).turnStatus)
      .toBe("interrupted");
    expect(result).toMatchObject({ interruptSent: true, readAttempts: 2 });
  });

  test.each([
    ["still-active", "PROVIDER_TERMINAL_NOT_PROVEN"],
    ["wrong-thread", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["wrong-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["missing-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["duplicate-turn", "PROVIDER_TERMINAL_CORRELATION_MISMATCH"],
    ["missing-completed-at", "PROVIDER_TERMINAL_RESPONSE_INVALID"],
    ["unknown-status", "PROVIDER_TERMINAL_RESPONSE_INVALID"],
    ["malformed", "HARNESS_PROTOCOL_MALFORMED"],
    ["eof", "HARNESS_UNAVAILABLE"],
  ])("fails closed on %s", async (mode, code) => {
    await expect(read(mode, {
      maximumReadAttempts: 2,
      readBackoffMs: 1,
      shutdownGraceMs: 25,
    })).rejects.toMatchObject({ code });
  });

  test("bounds an unresponsive cleanup provider", async () => {
    await expect(read("hang", {
      handshakeTimeoutMs: 25,
      shutdownGraceMs: 25,
    })).rejects.toMatchObject({ code: "HARNESS_HANDSHAKE_TIMEOUT" });
  });
});

async function read(
  mode: string,
  overrides: Partial<CodexProviderTerminalReadOptions> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "spaces-codex-cleanup."));
  homes.push(home);
  const environment = isolatedCodexEnvironment(home);
  return await readCodexProviderTurnTerminal({
    executable: process.execPath,
    command: [process.execPath, fixture, mode],
    cwd: home,
    environment,
    providerSessionRef: "codex-thread",
    providerTurnRef: "codex-turn",
    handshakeTimeoutMs: 1_000,
    shutdownGraceMs: 100,
    verifiedTransport: createFixtureCodexTransport(
      () =>
        Bun.spawn([process.execPath, fixture, mode], {
          cwd: home,
          env: environment,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        }),
      // A hung fixture must be gone by the time the suite checks for orphans,
      // while a fixture that is merely finishing its write still gets a moment.
      50,
    ),
    ...overrides,
  });
}

async function fixtureProcessCount(): Promise<number> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout)
    .split("\n")
    .filter((line) => line.includes(fixture) && !line.includes("bun test"))
    .length;
}
