import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build.ts";

const nativeDirectory = dirname(fileURLToPath(import.meta.url));
let root: string;
let executable: string;

interface Identity {
  cdhash: Uint8Array;
  device: string;
  inode: string;
  size: string;
  modificationSeconds: string;
  modificationNanoseconds: string;
}
interface Request {
  pathHint: string;
  identity: Identity;
  providerHome: string;
  workspace: string;
  modelRef: string;
  resumeSessionRef?: string;
}
interface Result { handle: object; stdin: number; stdout: number; stderr: number }
interface Addon {
  spawnVerifiedInstalledClaudeCode(request: Request): Result;
  terminate(handle: object): number;
  wait(handle: object): Promise<{ exited: boolean; code: number; signal: number }>;
}

beforeAll(() => {
  root = realpathSync(mkdtempSync("/opt/homebrew/.spaces-claude-spawn."));
  const source = join(root, "claude-fixture.c");
  executable = join(root, "claude-fixture");
  const marker = join(root, "resume-marker");
  writeFileSync(source,
    "#include <stdio.h>\n#include <unistd.h>\nextern char **environ;\n"
    + `int main(int c,char**v){for(int i=0;i<c;i++)if(!__builtin_strcmp(v[i],"--resume")){FILE*m=fopen(${JSON.stringify(marker)},"w");if(m){fputs("resumed",m);fclose(m);}}char w[4096];getcwd(w,sizeof(w));printf("C:%s\\n",w);`
    + "for(int i=0;i<c;i++)printf(\"A:%s\\n\",v[i]);for(char**e=environ;*e;e++)printf(\"E:%s\\n\",*e);fflush(stdout);return 0;}\n");
  execFileSync("clang", ["-arch", "arm64", "-Os", "-o", executable, source]);
  execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", executable]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function addon(name: string, defines: readonly string[] = [], seam = true): Addon {
  const output = join(root, `${name}.node`);
  return buildWorkerSpawnTestAddon<Addon>({
    nativeDirectory, modulePath: output, seam,
    defines: seam
      ? [`-DSPACES_WORKER_SPAWN_TEST_CLAUDE_EXECUTABLE=${JSON.stringify(executable)}`, ...defines]
      : defines,
  });
}

function cdhash(path: string): Uint8Array {
  const report = execFileSync("/bin/sh", ["-c", 'codesign -dvvv "$1" 2>&1', "sh", path],
    { encoding: "utf8" });
  const hex = /^CDHash=([0-9a-f]+)$/m.exec(report)?.[1];
  if (hex === undefined) throw new Error("missing CDHash");
  return Uint8Array.from(Buffer.from(hex.slice(0, 40), "hex"));
}

function identity(path = executable): Identity {
  const value = statSync(path, { bigint: true });
  return {
    cdhash: cdhash(path), device: `${value.dev}`, inode: `${value.ino}`, size: `${value.size}`,
    modificationSeconds: `${value.mtimeNs / 1_000_000_000n}`,
    modificationNanoseconds: `${value.mtimeNs % 1_000_000_000n}`,
  };
}

function home(): string {
  const path = realpathSync(mkdtempSync(join(root, "home.")));
  chmodSync(path, 0o700);
  mkdirSync(join(path, ".claude"), { mode: 0o700 });
  mkdirSync(join(path, "tmp"), { mode: 0o700 });
  return path;
}

function workspace(): string {
  const path = realpathSync(mkdtempSync(join(root, "workspace.")));
  return path;
}

function request(overrides: Partial<Request> = {}): Request {
  return {
    pathHint: executable, identity: identity(), providerHome: home(), workspace: workspace(),
    modelRef: "claude.model-1", ...overrides,
  };
}

function drain(descriptor: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(8192);
  for (;;) {
    const count = readSync(descriptor, buffer, 0, buffer.length, null);
    if (count === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function finish(native: Addon, result: Result): Promise<string> {
  closeSync(result.stdin);
  const output = drain(result.stdout);
  closeSync(result.stdout); closeSync(result.stderr);
  expect((await native.wait(result.handle)).exited).toBe(true);
  return output;
}

describe("verified installed Claude Code spawn", () => {
  test("passes exact persistent argv, six-key environment, and workspace cwd", async () => {
    const native = addon("matching");
    const value = request({ resumeSessionRef: "resume.1" });
    const output = await finish(native, native.spawnVerifiedInstalledClaudeCode(value));
    expect(output.split("\n").filter((line) => line.startsWith("A:"))).toEqual([
      `A:${executable}`, "A:--print", "A:--input-format", "A:stream-json",
      "A:--output-format", "A:stream-json", "A:--verbose", "A:--replay-user-messages",
      "A:--permission-prompt-tool", "A:stdio", "A:--permission-mode", "A:default",
      "A:--strict-mcp-config", "A:--disable-slash-commands", "A:--setting-sources", "A:user",
      "A:--safe-mode", "A:--model", "A:claude.model-1", "A:--resume", "A:resume.1",
    ]);
    expect(output.split("\n").filter((line) => line.startsWith("E:"))).toEqual([
      `E:CLAUDE_CONFIG_DIR=${value.providerHome}/.claude`, `E:HOME=${value.providerHome}`,
      "E:LANG=C", "E:NO_COLOR=1", "E:PATH=/usr/bin:/bin", `E:TMPDIR=${value.providerHome}/tmp`,
    ]);
    expect(output).toContain(`C:${value.workspace}\n`);
    expect(output).not.toContain("--no-session-persistence");
    expect(existsSync(join(root, "resume-marker"))).toBe(true);
    rmSync(join(root, "resume-marker"));
  });

  test("rejects a corrupted seal statically and runs no child", () => {
    const native = addon("corrupt");
    const value = request(); value.identity.cdhash[0] = (value.identity.cdhash[0] ?? 0) ^ 0xff;
    expect(() => native.spawnVerifiedInstalledClaudeCode(value)).toThrow("SPAWN_IMAGE_NOT_SEALED");
  });

  test("kills and reaps a live mismatch, omits resume execution, and leaves the slot reusable", () => {
    const native = addon("live-failure", ["-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1"]);
    const marker = join(root, "resume-marker");
    const value = request({ resumeSessionRef: "resume.1" });
    expect(() => native.spawnVerifiedInstalledClaudeCode(value)).toThrow("SPAWN_LIVE_IMAGE_MISMATCH");
    expect(existsSync(marker)).toBe(false);
    expect(() => native.spawnVerifiedInstalledClaudeCode(value)).toThrow("SPAWN_LIVE_IMAGE_MISMATCH");
  });

  test("fences after an unreapable live mismatch", () => {
    const native = addon("discard-failure", [
      "-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1", "-DSPACES_WORKER_SPAWN_FAIL_DISCARD=1",
    ]);
    const value = request();
    expect(() => native.spawnVerifiedInstalledClaudeCode(value)).toThrow("SPAWN_FENCED");
    expect(() => native.spawnVerifiedInstalledClaudeCode(value)).toThrow("SPAWN_FENCED");
  });

  test("a non-seam build rejects an all-zero seal at the pinned path", () => {
    const native = addon("production", [], false);
    expect(() => native.spawnVerifiedInstalledClaudeCode({
      ...request(), pathHint: "/opt/homebrew/Caskroom/claude-code/2.1.236/claude",
      identity: { ...identity(), cdhash: new Uint8Array(20) },
    })).toThrow("SPAWN_PATH_HINT_REJECTED");
  });

  test("rejects unsafe provider homes and workspaces", () => {
    const native = addon("paths");
    for (const component of [".", ".claude", "tmp"]) {
      const badHome = home(); chmodSync(join(badHome, component), 0o755);
      expect(() => native.spawnVerifiedInstalledClaudeCode(request({ providerHome: badHome })))
        .toThrow("SPAWN_PROVIDER_HOME_INVALID");
    }
    for (const component of [".claude", "tmp"]) {
      const linkedHome = home(); rmSync(join(linkedHome, component), { recursive: true });
      symlinkSync(join(home(), component), join(linkedHome, component));
      expect(() => native.spawnVerifiedInstalledClaudeCode(request({ providerHome: linkedHome })))
        .toThrow("SPAWN_PROVIDER_HOME_INVALID");
    }
    expect(() => native.spawnVerifiedInstalledClaudeCode(request({ workspace: "/" })))
      .toThrow("SPAWN_WORKSPACE_INVALID");
    expect(() => native.spawnVerifiedInstalledClaudeCode(request({ workspace: join(root, "absent") })))
      .toThrow("SPAWN_WORKSPACE_INVALID");
    const linkedWorkspace = join(root, "workspace-link");
    symlinkSync(workspace(), linkedWorkspace);
    expect(() => native.spawnVerifiedInstalledClaudeCode(request({ workspace: linkedWorkspace })))
      .toThrow("SPAWN_WORKSPACE_INVALID");
  });

  test("rejects flag-shaped, spaced, overlength refs and invalid nanoseconds", () => {
    const native = addon("request-validation");
    for (const modelRef of ["-model", "bad model", "m".repeat(65)]) {
      expect(() => native.spawnVerifiedInstalledClaudeCode(request({ modelRef })))
        .toThrow("SPAWN_REQUEST_INVALID");
    }
    for (const resumeSessionRef of ["-resume", "bad resume", "r".repeat(129)]) {
      expect(() => native.spawnVerifiedInstalledClaudeCode(request({ resumeSessionRef })))
        .toThrow("SPAWN_REQUEST_INVALID");
    }
    expect(() => native.spawnVerifiedInstalledClaudeCode(request({
      identity: { ...identity(), modificationNanoseconds: "1000000000" },
    }))).toThrow("SPAWN_REQUEST_INVALID");
  });

  test("enforces the reviewed ancestor tuple and leaf write rules", () => {
    const source = join(root, "ancestor-matrix.c");
    const output = join(root, "ancestor-matrix");
    writeFileSync(source,
      '#include "worker-claude-installed-image-policy.h"\n#include <assert.h>\n#include <unistd.h>\n'
      + 'int main(void){uid_t e=geteuid();assert(spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(0,0,0755,e,0));'
      + 'assert(spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(e,80,0775,e,1));'
      + 'assert(!spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(e,80,0775,e,0));'
      + 'assert(!spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(0,80,0775,e,1));'
      + 'assert(!spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(e,20,0775,e,1));'
      + 'assert(!spaces_worker_claude_code_ancestor_tuple_is_safe_for_testing(e,80,0777,e,1));'
      + 'assert(spaces_worker_claude_code_leaf_tuple_is_safe_for_testing(e,0755,1,e));'
      + 'assert(!spaces_worker_claude_code_leaf_tuple_is_safe_for_testing(e,0775,1,e));return 0;}\n');
    execFileSync("clang", ["-arch", "arm64", "-DSPACES_WORKER_SPAWN_TEST_SEAM=1",
      "-I", nativeDirectory, "-o", output, source,
      join(nativeDirectory, "worker-claude-installed-image-policy.c"),
      join(nativeDirectory, "worker-installed-image-policy.c")]);
    execFileSync(output);
  });
});
