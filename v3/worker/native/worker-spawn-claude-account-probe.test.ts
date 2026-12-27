import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build.ts";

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
  spawnVerifiedInstalledClaudeCodeLogin(request: Request): Result;
  takeClaudeCodeBrowserRequest(handle: object): Promise<Buffer>;
  spawnVerifiedInstalledClaudeCodeAccountProbe(request: Request): Result;
  wait(handle: object): Promise<{ exited: boolean; code: number; signal: number }>;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync("/opt/homebrew/.spaces-claude-probe."));
  const source = join(root, "claude-probe-fixture.c");
  executable = join(root, "claude-probe-fixture");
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

test("launches the fixed Claude account probe with closed argv, environment, and cwd", async () => {
  const native = addon("matching"); const value = request();
  const result = native.spawnVerifiedInstalledClaudeCodeAccountProbe(value);
  closeSync(result.stdin); const output = drain(result.stdout); closeSync(result.stdout); closeSync(result.stderr);
  expect((await native.wait(result.handle)).exited).toBe(true);
  expect(output.split("\n").filter((line) => line.startsWith("A:"))).toEqual([
    `A:${executable}`, "A:auth", "A:status", "A:--json",
  ]);
  expect(output.split("\n").filter((line) => line.startsWith("E:"))).toEqual([
    `E:CLAUDE_CONFIG_DIR=${value.providerHome}/.claude`, `E:HOME=${value.providerHome}`,
    "E:LANG=C", "E:NO_COLOR=1", "E:PATH=/usr/bin:/bin", `E:TMPDIR=${value.providerHome}/tmp`,
  ]);
  expect(output).toContain(`C:${value.providerHome}\n`);
});

test("rejects caller supplied execution fields for the account probe", async () => {
  const native = addon("fields");
  for (const extra of [{ modelRef: "model" }, { workspace: "/tmp" }, { argv: ["--bad"] }, { environment: {} }, { diagnostic: true }]) {
    expect(() => native.spawnVerifiedInstalledClaudeCodeAccountProbe({ ...request(), ...extra }))
      .toThrow("SPAWN_REQUEST_INVALID");
  }
  const inherited = Object.assign(Object.create({ diagnostic: true }), request());
  const nativeInherited = addon("inherited");
  const inheritedResult = nativeInherited.spawnVerifiedInstalledClaudeCodeAccountProbe(inherited);
  closeSync(inheritedResult.stdin); closeSync(inheritedResult.stdout); closeSync(inheritedResult.stderr);
  await nativeInherited.wait(inheritedResult.handle);

  const symbolField = request();
  Object.defineProperty(symbolField, Symbol("extra"), { enumerable: true, value: true });
  expect(() => native.spawnVerifiedInstalledClaudeCodeAccountProbe(symbolField))
    .toThrow("SPAWN_REQUEST_INVALID");
});


test("login rejects caller authority and malformed native generations before creating a listener", () => {
  const native = addon("login-refusals");
  const value = request();
  const previous = process.env.SPACES_WORKER_GENERATION;
  try {
    process.env.SPACES_WORKER_GENERATION = "1";
    for (const extra of [{ argv: [] }, { environment: {} }, { browserPath: "/bin/echo" },
      { socketPath: "/tmp/socket" }, { generation: "1" }, { diagnostic: true }]) {
      expect(() => native.spawnVerifiedInstalledClaudeCodeLogin({ ...value, ...extra }))
        .toThrow("SPAWN_REQUEST_INVALID");
    }
    for (const generation of [undefined, "", "0", "01", "-1", "+1", "1x", " 1",
      "18446744073709551616", "111111111111111111111"]) {
      if (generation === undefined) delete process.env.SPACES_WORKER_GENERATION;
      else process.env.SPACES_WORKER_GENERATION = generation;
      expect(() => native.spawnVerifiedInstalledClaudeCodeLogin(value)).toThrow("SPAWN_REQUEST_INVALID");
    }
    expect(() => native.takeClaudeCodeBrowserRequest({})).toThrow("CLAUDE_BROWSER_REQUEST_UNAVAILABLE");
  } finally {
    if (previous === undefined) delete process.env.SPACES_WORKER_GENERATION;
    else process.env.SPACES_WORKER_GENERATION = previous;
  }
});
