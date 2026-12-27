import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon } from "./worker-spawn-test-build";

const nativeRoot = dirname(fileURLToPath(import.meta.url));
const cdhashLength = 20;
let workspace: string;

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

interface Spawn { readonly handle: object; readonly stdin: number; readonly stdout: number; readonly stderr: number; }
interface WaitStatus { readonly exited: boolean; readonly code: number; readonly signal: number; [key: string]: unknown; }

function signedFixture(name: string, body: string): string {
  const path = join(workspace, name);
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
  const cdhash = Uint8Array.from({ length: cdhashLength }, (_, index) =>
    Number.parseInt(match[1]!.slice(index * 2, index * 2 + 2), 16));
  const facts = statSync(path, { bigint: true });
  return {
    cdhash, device: facts.dev.toString(), inode: facts.ino.toString(), size: facts.size.toString(),
    modificationSeconds: (facts.mtimeNs / 1_000_000_000n).toString(),
    modificationNanoseconds: (facts.mtimeNs % 1_000_000_000n).toString(),
  };
}

function addon(name: string, executable: string, defines: string[] = []): Addon {
  const path = join(workspace, `${name}.node`);
  return buildWorkerSpawnTestAddon<Addon>({
    nativeDirectory: nativeRoot, modulePath: path,
    defines: [...defines,
      `-DSPACES_WORKER_SPAWN_TEST_EXECUTABLE=${JSON.stringify(executable)}`],
  });
}

function drain(fd: number): void {
  const buffer = Buffer.alloc(4096);
  while (readSync(fd, buffer, 0, buffer.length, null) > 0) { /* exact EOF drain */ }
}

beforeAll(() => { workspace = realpathSync(mkdtempSync(join(tmpdir(), "spaces-worker-diagnostic-test."))); });
afterAll(() => { rmSync(workspace, { recursive: true, force: true }); });

describe("verified installed Codex diagnostic custody", () => {
  test("real diagnostic route returns all six bodies after exact reap", async () => {
    const fixture = signedFixture(
      "diagnostic-six-body",
      "#include <fcntl.h>\n#include <unistd.h>\n"
      + "static int p(const char*n,char c){int f=open(n,O_WRONLY|O_TRUNC|O_NOFOLLOW);"
      + "if(f<0)return 1;write(f,&c,1);close(f);return 0;}"
      + "int main(void){return p(\"schemas/codex_app_server_protocol.schemas.json\",'A')"
      + "+p(\"schemas/codex_app_server_protocol.v2.schemas.json\",'B')"
      + "+p(\"schemas/ClientRequest.json\",'C')+p(\"schemas/ClientNotification.json\",'D')"
      + "+p(\"schemas/ServerNotification.json\",'E')+p(\"schemas/v1/InitializeResponse.json\",'F');}\n",
    );
    const native = addon("SpacesWorkerDiagnosticSixBody", fixture);
    const child = native.spawnVerifiedInstalledCodexSchema({
      identity: identity(fixture), diagnostic: true,
    });
    closeSync(child.stdin); drain(child.stdout); drain(child.stderr);
    const status = await native.wait(child.handle);
    expect(status).toMatchObject({ exited: true, code: 0, signal: 0 });
    expect(Array.from(status.schema as Uint8Array)).toEqual([65]);
    expect(Array.from(status.v2Schema as Uint8Array)).toEqual([66]);
    expect(Array.from(status.clientRequests as Uint8Array)).toEqual([67]);
    expect(Array.from(status.clientNotifications as Uint8Array)).toEqual([68]);
    expect(Array.from(status.serverNotifications as Uint8Array)).toEqual([69]);
    expect(Array.from(status.initializeResponse as Uint8Array)).toEqual([70]);
    closeSync(child.stdout); closeSync(child.stderr);
  });

  test("real diagnostic route rejects missing fifth or sixth body", async () => {
    const fixture = signedFixture(
      "diagnostic-missing-body",
      "#include <fcntl.h>\n#include <unistd.h>\n"
      + "static int p(const char*n){int f=open(n,O_WRONLY|O_TRUNC|O_NOFOLLOW);"
      + "if(f<0)return 1;write(f,\"X\",1);close(f);return 0;}"
      + "int main(void){return p(\"schemas/codex_app_server_protocol.schemas.json\")"
      + "+p(\"schemas/codex_app_server_protocol.v2.schemas.json\")+p(\"schemas/ClientRequest.json\")"
      + "+p(\"schemas/ClientNotification.json\")+p(\"schemas/ServerNotification.json\");}\n",
    );
    const native = addon("SpacesWorkerDiagnosticMissingBody", fixture);
    const child = native.spawnVerifiedInstalledCodexSchema({ identity: identity(fixture), diagnostic: true });
    closeSync(child.stdin); drain(child.stdout); drain(child.stderr);
    await expect(native.wait(child.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
  });

  test("cleanup failure propagates through the actual diagnostic wait path", async () => {
    const fixture = signedFixture(
      "diagnostic-cleanup-failure",
      "#include <fcntl.h>\n#include <unistd.h>\n"
      + "static int p(const char*n){int f=open(n,O_WRONLY|O_TRUNC|O_NOFOLLOW);"
      + "if(f<0)return 1;write(f,\"X\",1);close(f);return 0;}"
      + "int main(void){return p(\"schemas/codex_app_server_protocol.schemas.json\")"
      + "+p(\"schemas/codex_app_server_protocol.v2.schemas.json\")+p(\"schemas/ClientRequest.json\")"
      + "+p(\"schemas/ClientNotification.json\")+p(\"schemas/ServerNotification.json\")"
      + "+p(\"schemas/v1/InitializeResponse.json\");}\n",
    );
    const native = addon("SpacesWorkerDiagnosticCleanupFailure", fixture,
      ["-DSPACES_WORKER_TEST_FAIL_CLEANUP=1"]);
    const child = native.spawnVerifiedInstalledCodexSchema({ identity: identity(fixture), diagnostic: true });
    closeSync(child.stdin); drain(child.stdout); drain(child.stderr);
    await expect(native.wait(child.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
    closeSync(child.stdout); closeSync(child.stderr);
  });

  test("retained descriptor close failure propagates through diagnostic wait", async () => {
    const fixture = signedFixture(
      "diagnostic-close-failure",
      "#include <fcntl.h>\n#include <unistd.h>\n"
      + "static int p(const char*n){int f=open(n,O_WRONLY|O_TRUNC|O_NOFOLLOW);"
      + "if(f<0)return 1;write(f,\"X\",1);close(f);return 0;}"
      + "int main(void){return p(\"schemas/codex_app_server_protocol.schemas.json\")"
      + "+p(\"schemas/codex_app_server_protocol.v2.schemas.json\")+p(\"schemas/ClientRequest.json\")"
      + "+p(\"schemas/ClientNotification.json\")+p(\"schemas/ServerNotification.json\")"
      + "+p(\"schemas/v1/InitializeResponse.json\");}\n",
    );
    const native = addon("SpacesWorkerDiagnosticCloseFailure", fixture,
      ["-DSPACES_WORKER_TEST_FAIL_CLOSE=1"]);
    const child = native.spawnVerifiedInstalledCodexSchema({ identity: identity(fixture), diagnostic: true });
    closeSync(child.stdin); drain(child.stdout); drain(child.stderr);
    await expect(native.wait(child.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
    closeSync(child.stdout); closeSync(child.stderr);
  });
});
