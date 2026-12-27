import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build.ts";

/**
 * The production local-user status probe, exercised through the real N-API export and a real
 * posix_spawn — not through the builders in isolation.
 *
 * The fixture stands in for the pinned Claude image and reports its own argv, environment and cwd,
 * so this asserts what the child actually received. Three properties matter and are checked here
 * rather than inferred: the probe asks for account status under safe mode and nothing else; HOME
 * and USER are the effective user's own, from the passwd record rather than any request field;
 * and TMPDIR remains the Spaces-owned managed directory while CLAUDE_CONFIG_DIR is absent, so the
 * CLI keeps the default configuration namespace the account actually lives in.
 */
const nativeDirectory = realpathSync(join(fileURLToPath(import.meta.url), ".."));
let root: string;
let executable: string;

interface Identity {
  cdhash: Uint8Array; device: string; inode: string; size: string;
  modificationSeconds: string; modificationNanoseconds: string;
}
interface Request { pathHint: string; identity: Identity; providerHome: string; [key: string]: unknown }
interface Result { handle: object; stdin: number; stdout: number; stderr: number }
interface Addon {
  spawnVerifiedInstalledClaudeCodeAccountProbe(request: Request): Result;
  spawnVerifiedInstalledClaudeCodeLocalAccountProbe(request: Request): Result;
  wait(handle: object): Promise<{ exited: boolean; code: number; signal: number }>;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync("/opt/homebrew/.spaces-claude-local-probe."));
  const source = join(root, "local-probe-fixture.c");
  executable = join(root, "local-probe-fixture");
  writeFileSync(source,
    "#include <stdio.h>\n#include <unistd.h>\nextern char **environ;\n"
    + "int main(int c,char**v){char w[4096];getcwd(w,sizeof(w));printf(\"C:%s\\n\",w);"
    + "for(int i=0;i<c;i++)printf(\"A:%s\\n\",v[i]);for(char**e=environ;*e;e++)printf(\"E:%s\\n\",*e);fflush(stdout);return 0;}\n");
  execFileSync("clang", ["-arch", "arm64", "-Os", "-o", executable, source]);
  execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", executable]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function addon(name: string): Addon {
  return buildWorkerSpawnTestAddon<Addon>({
    nativeDirectory, modulePath: join(root, `${name}.node`),
    defines: [`-DSPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE=${JSON.stringify(executable)}`],
  });
}
function cdhash(path: string): Uint8Array {
  const report = execFileSync("/bin/sh", ["-c", 'codesign -dvvv "$1" 2>&1', "sh", path], { encoding: "utf8" });
  const hex = /^CDHash=([0-9a-f]+)$/m.exec(report)?.[1];
  if (hex === undefined) throw new Error("missing CDHash");
  return Uint8Array.from(Buffer.from(hex.slice(0, 40), "hex"));
}
function home(): string {
  const path = realpathSync(mkdtempSync(join(root, "home.")));
  chmodSync(path, 0o700); mkdirSync(join(path, ".claude"), { mode: 0o700 }); mkdirSync(join(path, "tmp"), { mode: 0o700 });
  return path;
}
function request(): Request {
  const value = statSync(executable, { bigint: true });
  return { pathHint: executable, identity: {
    cdhash: cdhash(executable), device: `${value.dev}`, inode: `${value.ino}`, size: `${value.size}`,
    modificationSeconds: `${value.mtimeNs / 1_000_000_000n}`,
    modificationNanoseconds: `${value.mtimeNs % 1_000_000_000n}`,
  }, providerHome: home() };
}
function drain(descriptor: number): string {
  const chunks: Buffer[] = []; const buffer = Buffer.alloc(8192);
  for (;;) { const count = readSync(descriptor, buffer, 0, buffer.length, null); if (count === 0) break; chunks.push(Buffer.from(buffer.subarray(0, count))); }
  return Buffer.concat(chunks).toString("utf8");
}
function launch(native: Addon, value: Request, local: boolean): Promise<string> {
  const result = local
    ? native.spawnVerifiedInstalledClaudeCodeLocalAccountProbe(value)
    : native.spawnVerifiedInstalledClaudeCodeAccountProbe(value);
  closeSync(result.stdin);
  const output = drain(result.stdout);
  closeSync(result.stdout); closeSync(result.stderr);
  return native.wait(result.handle).then((status) => {
    expect(status.exited).toBe(true);
    return output;
  });
}

test("probes the local account under safe mode with effective-uid HOME and USER", async () => {
  const native = addon("local-matching");
  const value = request();
  const account = userInfo();
  const output = await launch(native, value, true);

  expect(output.split("\n").filter((line) => line.startsWith("A:"))).toEqual([
    `A:${executable}`, "A:--safe-mode", "A:auth", "A:status", "A:--json",
  ]);
  // The exact six values, in emitted order. CLAUDE_CONFIG_DIR is absent by construction: naming
  // the CLI's own default path suppressed the account, so the override is omitted entirely.
  expect(output.split("\n").filter((line) => line.startsWith("E:"))).toEqual([
    `E:HOME=${account.homedir}`, "E:LANG=C", "E:NO_COLOR=1", "E:PATH=/usr/bin:/bin",
    `E:TMPDIR=${value.providerHome}/tmp`, `E:USER=${account.username}`,
  ]);
  // Execution never enters the local home: the child still runs in the Spaces-owned profile.
  expect(output).toContain(`C:${value.providerHome}\n`);
  // The account under probe is not the request's provider home.
  expect(account.homedir).not.toBe(value.providerHome);
});

test("keeps the managed probe byte-identical alongside the local export", async () => {
  const native = addon("local-managed-unchanged");
  const value = request();
  const output = await launch(native, value, false);

  expect(output.split("\n").filter((line) => line.startsWith("A:"))).toEqual([
    `A:${executable}`, "A:auth", "A:status", "A:--json",
  ]);
  expect(output.split("\n").filter((line) => line.startsWith("E:"))).toEqual([
    `E:CLAUDE_CONFIG_DIR=${value.providerHome}/.claude`, `E:HOME=${value.providerHome}`,
    "E:LANG=C", "E:NO_COLOR=1", "E:PATH=/usr/bin:/bin", `E:TMPDIR=${value.providerHome}/tmp`,
  ]);
});

test("refuses caller supplied fields on the local probe exactly as the managed probe does", async () => {
  const native = addon("local-fields");
  for (const extra of [{ modelRef: "model" }, { workspace: "/tmp" }, { argv: ["--bad"] },
    { environment: {} }, { diagnostic: true }, { userHome: "/Users/example" }, { user: "other" },
    { providerStateRef: "spaces.provider-state.claude-code.local-user.v1" }]) {
    expect(() => native.spawnVerifiedInstalledClaudeCodeLocalAccountProbe({ ...request(), ...extra }))
      .toThrow("SPAWN_REQUEST_INVALID");
  }
  const symbolField = request();
  Object.defineProperty(symbolField, Symbol("extra"), { enumerable: true, value: true });
  expect(() => native.spawnVerifiedInstalledClaudeCodeLocalAccountProbe(symbolField))
    .toThrow("SPAWN_REQUEST_INVALID");

  // An inherited property is not an own request field; it must not fail the launch either way.
  const inherited = Object.assign(Object.create({ diagnostic: true }), request());
  const nativeInherited = addon("local-inherited");
  const result = nativeInherited.spawnVerifiedInstalledClaudeCodeLocalAccountProbe(inherited);
  closeSync(result.stdin); closeSync(result.stdout); closeSync(result.stderr);
  await nativeInherited.wait(result.handle);
});

test("refuses an unsafe, absent or relative provider home rather than substituting one", () => {
  const native = addon("local-home-refusals");
  const unsafe = realpathSync(mkdtempSync(join(root, "unsafe.")));
  chmodSync(unsafe, 0o777);
  // A directory that exists but lacks the required private .claude/tmp layout.
  const bare = realpathSync(mkdtempSync(join(root, "bare.")));
  chmodSync(bare, 0o700);
  for (const providerHome of [unsafe, bare, join(root, "absent"), "/", "relative", ""]) {
    expect(() => native.spawnVerifiedInstalledClaudeCodeLocalAccountProbe(
      { ...request(), providerHome })).toThrow();
  }
});
