import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build";

const nativeRoot = dirname(fileURLToPath(import.meta.url));
const workspace = { path: "" };

interface Identity {
  readonly cdhash: Uint8Array;
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly modificationSeconds: string;
  readonly modificationNanoseconds: string;
}

interface Addon {
  spawnVerifiedInstalledCodexSchema(request: { identity: Identity; diagnostic?: boolean }): Spawn;
  wait(handle: object): Promise<WaitStatus>;
}

interface Spawn {
  readonly handle: object;
  readonly stdin: number;
  readonly stdout: number;
  readonly stderr: number;
}

interface WaitStatus {
  readonly exited: boolean;
  readonly code: number;
  readonly signal: number;
  readonly schema: Uint8Array;
  readonly v2Schema: Uint8Array;
  readonly clientRequests: Uint8Array;
  readonly clientNotifications: Uint8Array;
  readonly serverNotifications: Uint8Array;
  readonly initializeResponse: Uint8Array;
}

function signedFixture(name: string, body: string): string {
  const path = join(workspace.path, name);
  const source = `${path}.c`;
  writeFileSync(source, body);
  execFileSync("clang", ["-arch", "arm64", "-Os", "-o", path, source]);
  execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", path]);
  return path;
}

function identity(path: string): Identity {
  const report = execFileSync("/bin/sh", ["-c", 'codesign -dvvv "$1" 2>&1', "sh", path], { encoding: "utf8" });
  const match = /^CDHash=([0-9a-f]+)$/m.exec(report);
  if (match === null) throw new Error("missing CDHash");
  const cdhash = Uint8Array.from({ length: 20 }, (_, index) =>
    Number.parseInt(match[1]!.slice(index * 2, index * 2 + 2), 16));
  const facts = statSync(path, { bigint: true });
  return {
    cdhash, device: facts.dev.toString(), inode: facts.ino.toString(), size: facts.size.toString(),
    modificationSeconds: (facts.mtimeNs / 1_000_000_000n).toString(),
    modificationNanoseconds: (facts.mtimeNs % 1_000_000_000n).toString(),
  };
}

function addon(name: string, executable: string): Addon {
  const path = join(workspace.path, `${name}.node`);
  return buildWorkerSpawnTestAddon<Addon>({
    nativeDirectory: nativeRoot, modulePath: path,
    defines: [`-DSPACES_WORKER_SPAWN_TEST_EXECUTABLE=${JSON.stringify(executable)}`],
  });
}

function drain(fd: number): void {
  const buffer = Buffer.alloc(4096);
  while (readSync(fd, buffer, 0, buffer.length, null) > 0) { /* exact EOF drain */ }
}

beforeAll(() => { workspace.path = realpathSync(mkdtempSync(join(tmpdir(), "spaces-worker-generated-tree."))); });
afterAll(() => { rmSync(workspace.path, { recursive: true, force: true }); });

test("six-body diagnostic succeeds when Codex leaves a bounded generated tree", async () => {
  const fixture = signedFixture(
    "diagnostic-generated-tree",
    `#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
static int body(const char *name, char value) {
  int fd = open(name, O_WRONLY | O_TRUNC | O_NOFOLLOW);
  if (fd < 0 || write(fd, &value, 1) != 1) return 1;
  return close(fd) == 0 ? 0 : 1;
}
static int generated_tree(void) {
  if (mkdir("schemas/v2", 0755) != 0) return 1;
  for (int index = 0; index < 300; index += 1) {
    char directory[64];
    char file[96];
    int width = snprintf(directory, sizeof(directory), "schemas/v2/d%03d", index);
    if (width <= 0 || mkdir(directory, 0755) != 0) return 1;
    width = snprintf(file, sizeof(file), "%s/InitializeResponse.json", directory);
    if (width <= 0) return 1;
    int fd = open(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644);
    if (fd < 0 || write(fd, "{}", 2) != 2 || close(fd) != 0) return 1;
  }
  return 0;
}
int main(void) {
  return body("schemas/codex_app_server_protocol.schemas.json", 'A')
    + body("schemas/codex_app_server_protocol.v2.schemas.json", 'B')
    + body("schemas/ClientRequest.json", 'C')
    + body("schemas/ClientNotification.json", 'D')
    + body("schemas/ServerNotification.json", 'E')
    + body("schemas/v1/InitializeResponse.json", 'F')
    + generated_tree();
}
`,
  );
  const native = addon("SpacesWorkerDiagnosticGeneratedTree", fixture);
  const child = native.spawnVerifiedInstalledCodexSchema({ identity: identity(fixture), diagnostic: true });
  closeSync(child.stdin);
  drain(child.stdout);
  drain(child.stderr);
  const status = await native.wait(child.handle);
  expect(status).toMatchObject({ exited: true, code: 0, signal: 0 });
  expect(Array.from(status.schema)).toEqual([65]);
  expect(Array.from(status.v2Schema)).toEqual([66]);
  expect(Array.from(status.clientRequests)).toEqual([67]);
  expect(Array.from(status.clientNotifications)).toEqual([68]);
  expect(Array.from(status.serverNotifications)).toEqual([69]);
  expect(Array.from(status.initializeResponse)).toEqual([70]);
  closeSync(child.stdout);
  closeSync(child.stderr);
});
