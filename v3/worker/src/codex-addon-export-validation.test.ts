import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PRODUCTION_CODEX_ADDON_EXPORTS, hasExactCodexAddonExports } from "./codex-addon-export-validation.ts";

const codex = [
  "closeEnrollmentMainOutput", "interrupt", "spawnVerifiedInstalledCodex",
  "spawnVerifiedInstalledCodexSchema", "spawnVerifiedInstalledCodexVersion", "terminate", "wait",
];
const observer = ["spawnVerifiedInstalledCodexObserver"];
const account = ["spawnVerifiedInstalledClaudeCode", "spawnVerifiedInstalledClaudeCodeAccountProbe",
  "spawnVerifiedInstalledClaudeCodeLocalAccountProbe"];
const enrollment = ["spawnVerifiedInstalledClaudeCodeLogin", "takeClaudeCodeBrowserRequest"];

function addon(names: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(names.map((name) => [name, () => undefined]));
}

describe("native Codex addon export validation", () => {
  test.each([
    ["Codex-only", codex],
    ["Codex plus Claude account", [...codex, ...account]],
    ["Codex plus Claude account and enrollment", [...codex, ...account, ...enrollment]],
    ["Codex plus observer", [...codex, ...observer]],
    ["Codex plus observer and Claude account", [...codex, ...observer, ...account]],
    ["full production image", [...codex, ...observer, ...account, ...enrollment]],
  ])("accepts the exact %s surface", (_, names) => {
    expect(hasExactCodexAddonExports(addon(names))).toBe(true);
  });

  test.each([
    ["enrollment without account pair", [...codex, ...enrollment]],
    ["partial account group", [...codex, account[0]!]],
    // A build must not ship one account source's probe without the other.
    ["managed probe without the local probe", [...codex, account[0]!, account[1]!]],
    ["local probe without the managed probe", [...codex, account[0]!, account[2]!]],
    ["partial enrollment pair", [...codex, ...account, enrollment[0]!]],
    ["nonfunction export", Object.assign(addon(codex), { wait: null })],
    ["unexpected export", [...codex, "unexpected"]],
    ["observer export that is not a function", Object.assign(addon([...codex, ...observer]), {
      spawnVerifiedInstalledCodexObserver: 1,
    })],
    ["null", null],
  ])("rejects %s", (_, value) => {
    expect(hasExactCodexAddonExports(typeof value === "object" && value !== null && !Array.isArray(value)
      ? value : value === null ? null : addon(value as string[]))).toBe(false);
  });

  // The production Worker refuses its own addon with VERIFIED_DISCOVERY_ADDON_MALFORMED when the
  // native entries table and this list disagree, and the Host then fails startup. The test-seam
  // addon hides some exports, so only reading the C table itself covers the production image.
  test("expects exactly the exports the native entries table registers", () => {
    const source = readFileSync(new URL("../native/worker-spawn.c", import.meta.url), "utf8");
    const table = source.slice(source.indexOf("entries[] ="), source.indexOf("};", source.indexOf("entries[] =")));
    const registered = [...table.matchAll(/\{"([A-Za-z]+)",\s*[a-z_]+\}/g)].map((match) => match[1]!);
    expect(registered.length).toBeGreaterThan(0);
    expect([...registered].sort()).toEqual([...PRODUCTION_CODEX_ADDON_EXPORTS].sort());
    expect(hasExactCodexAddonExports(addon(registered))).toBe(true);
  });
});
