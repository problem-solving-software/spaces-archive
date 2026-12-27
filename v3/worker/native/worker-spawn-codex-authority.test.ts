import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installedCodexCommand,
  installedCodexObserverCommand,
  installedCodexProviderGovernedCommand,
  processArgumentVectorSha256,
} from "../../shared/ts/installed-codex-profile.ts";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build.ts";

test("the actual native Codex child receives exactly the argv authorized by the Host", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-authority-")));
  try {
    const executable = join(root, "reporter");
    writeFileSync(`${executable}.c`, '#include <stdio.h>\nint main(int n,char**v){for(int i=0;i<n;i++) puts(v[i]); return 0;}\n');
    execFileSync("clang", ["-arch", "arm64", "-o", executable, `${executable}.c`]);
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", executable]);
    const report = spawnSync("codesign", ["-dvvv", executable], { encoding: "utf8" });
    const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(report.stderr)?.[1];
    expect(cdhash).toBeDefined();
    const stat = statSync(executable, { bigint: true });
    const identity = { cdhash: new Uint8Array(Buffer.from(cdhash!, "hex")), device: String(stat.dev),
      inode: String(stat.ino), size: String(stat.size), modificationSeconds: String(stat.mtimeNs / 1_000_000_000n),
      modificationNanoseconds: String(stat.mtimeNs % 1_000_000_000n) };
    const providerHome = join(root, "home");
    mkdirSync(providerHome, { mode: 0o700 });
    mkdirSync(join(providerHome, ".codex"), { mode: 0o700 });
    const addon = buildWorkerSpawnTestAddon<{
      spawnVerifiedInstalledCodex(request: unknown): { handle: object; stdin: number; stdout: number; stderr: number };
      wait(handle: object): Promise<{ exited: boolean; code: number }>;
    }>({ nativeDirectory: import.meta.dir, modulePath: join(root, "spawn.node") });
    const child = addon.spawnVerifiedInstalledCodex({ pathHint: executable, identity, providerHome });
    closeSync(child.stdin);
    try {
      expect(await addon.wait(child.handle)).toMatchObject({ exited: true, code: 0 });
      expect(readFileSync(child.stdout, "utf8").trimEnd().split("\n")).toEqual([...installedCodexCommand(executable)]);
    } finally { closeSync(child.stdout); closeSync(child.stderr); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("the observer child receives only the pinned owned-socket argv", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-observer-authority-")));
  try {
    const executable = join(root, "reporter");
    writeFileSync(`${executable}.c`, '#include <stdio.h>\nint main(int n,char**v){for(int i=0;i<n;i++) puts(v[i]); return 0;}\n');
    execFileSync("clang", ["-arch", "arm64", "-o", executable, `${executable}.c`]);
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", executable]);
    const report = spawnSync("codesign", ["-dvvv", executable], { encoding: "utf8" });
    const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(report.stderr)?.[1];
    const stat = statSync(executable, { bigint: true });
    const identity = { cdhash: new Uint8Array(Buffer.from(cdhash!, "hex")), device: String(stat.dev),
      inode: String(stat.ino), size: String(stat.size), modificationSeconds: String(stat.mtimeNs / 1_000_000_000n),
      modificationNanoseconds: String(stat.mtimeNs % 1_000_000_000n) };
    const providerHome = join(root, "home");
    const socketDirectory = join(root, "socket");
    mkdirSync(providerHome, { mode: 0o700 });
    mkdirSync(join(providerHome, ".codex"), { mode: 0o700 });
    mkdirSync(socketDirectory, { mode: 0o700 });
    const socketPath = join(socketDirectory, "app-server.sock");
    const addon = buildWorkerSpawnTestAddon<{
      spawnVerifiedInstalledCodexObserver(request: unknown): { handle: object; stdin: number; stdout: number; stderr: number };
      wait(handle: object): Promise<{ exited: boolean; code: number }>;
    }>({ nativeDirectory: import.meta.dir, modulePath: join(root, "spawn.node"),
      defines: ["-DSPACES_WORKER_SPAWN_TEST_CODEX_OBSERVER=1"] });
    const child = addon.spawnVerifiedInstalledCodexObserver({
      pathHint: executable, identity, providerHome, executionProfile: "provider_governed", socketPath,
    });
    closeSync(child.stdin);
    try {
      expect(await addon.wait(child.handle)).toMatchObject({ exited: true, code: 0 });
      expect(readFileSync(child.stdout, "utf8").trimEnd().split("\n"))
        .toEqual([...installedCodexObserverCommand(executable, socketPath)]);
    } finally { closeSync(child.stdout); closeSync(child.stderr); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("the provider-governed native Codex child receives its separately authorized argv", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "spaces-codex-local-authority-")));
  try {
    const executable = join(root, "reporter");
    writeFileSync(`${executable}.c`, '#include <stdio.h>\nint main(int n,char**v){for(int i=0;i<n;i++) puts(v[i]); return 0;}\n');
    execFileSync("clang", ["-arch", "arm64", "-o", executable, `${executable}.c`]);
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", executable]);
    const report = spawnSync("codesign", ["-dvvv", executable], { encoding: "utf8" });
    const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(report.stderr)?.[1];
    expect(cdhash).toBeDefined();
    const stat = statSync(executable, { bigint: true });
    const identity = { cdhash: new Uint8Array(Buffer.from(cdhash!, "hex")), device: String(stat.dev),
      inode: String(stat.ino), size: String(stat.size), modificationSeconds: String(stat.mtimeNs / 1_000_000_000n),
      modificationNanoseconds: String(stat.mtimeNs % 1_000_000_000n) };
    const providerHome = join(root, "home");
    mkdirSync(providerHome, { mode: 0o700 });
    mkdirSync(join(providerHome, ".codex"), { mode: 0o700 });
    const addon = buildWorkerSpawnTestAddon<{
      spawnVerifiedInstalledCodex(request: unknown): { handle: object; stdin: number; stdout: number; stderr: number };
      wait(handle: object): Promise<{ exited: boolean; code: number }>;
    }>({ nativeDirectory: import.meta.dir, modulePath: join(root, "spawn.node") });
    expect(processArgumentVectorSha256(installedCodexProviderGovernedCommand(executable)))
      .not.toEqual(processArgumentVectorSha256(installedCodexCommand(executable)));
    expect(() => addon.spawnVerifiedInstalledCodex({
      pathHint: executable, identity, providerHome, executionProfile: "restricted",
    })).toThrow("SPAWN_REQUEST_INVALID");
    const child = addon.spawnVerifiedInstalledCodex({
      pathHint: executable, identity, providerHome, executionProfile: "provider_governed",
    });
    closeSync(child.stdin);
    try {
      expect(await addon.wait(child.handle)).toMatchObject({ exited: true, code: 0 });
      expect(readFileSync(child.stdout, "utf8").trimEnd().split("\n"))
        .toEqual([...installedCodexProviderGovernedCommand(executable)]);
    } finally { closeSync(child.stdout); closeSync(child.stderr); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);
