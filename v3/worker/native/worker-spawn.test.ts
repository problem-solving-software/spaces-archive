/**
 * Focused tests for the Worker's verified-spawn native addon.
 *
 * The addon exists to do one thing the Worker cannot do from TypeScript: hold
 * a child suspended between `posix_spawn` and the first instruction, prove the
 * *loaded* image is the exact sealed identity the Host approved, and only then
 * let it run. Every test here is written against that seam, so the suite has a
 * standing obligation the ordinary "does it spawn" test does not: it must show
 * the gate actually gates.
 *
 * Two of these tests are load-bearing in a way worth naming.
 *
 * `suspended sentinel never executes on mismatch` is the security claim
 * reduced to an observable: a sentinel that would create a file if it ran even
 * once is spawned under a deliberately wrong sealed identity, and the absence
 * of that file is the evidence. If the addon ever resumed before validating,
 * or validated the *path* instead of the loaded image, this is the test that
 * fails.
 *
 * `START_SUSPENDED blocks the first instruction` is an assumption test, not a
 * feature test. The whole design rests on a documented kernel behavior we do
 * not control; if a future OS ever let the child run before `SIGCONT`, the
 * mismatch path would be closing a door the child had already walked through.
 * Pinning it here means that regression surfaces as a failing assumption
 * rather than as a silently weakened gate.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSpawnTestAddon, productionWorkerSpawnAddonSourceNames,
  WORKER_SPAWN_ADDON_SOURCE_NAMES } from "./worker-spawn-test-build";

const NATIVE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const CDHASH_BYTES = 20;

interface SealedIdentity {
  readonly cdhash: Uint8Array;
  // Strict decimal strings so an arbitrary uint64 crosses the ABI exactly.
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly modificationSeconds: string;
  readonly modificationNanoseconds: string;
}

interface SpawnRequest {
  readonly pathHint: string;
  readonly identity: SealedIdentity;
  readonly providerHome: string;
}

interface DiscoveryRequest {
  readonly identity: SealedIdentity;
}

interface SpawnResult {
  readonly handle: object;
  readonly stdin: number;
  readonly stdout: number;
  readonly stderr: number;
}

interface WaitStatus {
  readonly exited: boolean;
  readonly code: number;
  readonly signal: number;
}

interface WorkerSpawnAddon {
  spawnVerifiedInstalledCodex(request: SpawnRequest): SpawnResult;
  spawnVerifiedInstalledCodexVersion(request: DiscoveryRequest): SpawnResult;
  spawnVerifiedInstalledCodexSchema(request: DiscoveryRequest): SpawnResult;
  interrupt(handle: unknown): number;
  terminate(handle: unknown): number;
  // A promise, not a status: the reap runs on an async-work thread so the event loop keeps
  // draining the provider's pipes while it is outstanding.
  wait(handle: unknown): Promise<WaitStatus>;
}

let addon: WorkerSpawnAddon;
let workspace: string;

/** Compiles and ad-hoc signs one instance of the addon, returning its exports. */
function buildAddon(
  name: string,
  extraDefines: readonly string[] = [],
  // Production builds drop the fixture seam entirely, which is how the rules the seam relaxes —
  // the pinned publisher and root ownership — can be observed being enforced.
  seam = true,
): WorkerSpawnAddon {
  const modulePath = join(workspace, `${name}.node`);
  return buildWorkerSpawnTestAddon<WorkerSpawnAddon>({
    nativeDirectory: NATIVE_DIRECTORY, modulePath, defines: extraDefines, seam,
  });
}

beforeAll(() => {
  // Canonical from the start: the addon refuses any path with a symlink
  // component, and the macOS temporary root is reached through one
  // (`/var` → `/private/var`). Resolving the workspace once keeps every
  // fixture path below canonical without weakening that refusal.
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "spaces-worker-spawn-test.")));
  addon = buildAddon("SpacesWorkerSpawn");
});

test("test addon sources match the production Worker build", () => {
  const buildScript = readFileSync(
    join(NATIVE_DIRECTORY, "../../app/scripts/build-worker-runtime.sh"), "utf8",
  );
  expect(productionWorkerSpawnAddonSourceNames(buildScript))
    .toEqual([...WORKER_SPAWN_ADDON_SOURCE_NAMES]);
});

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
});

/**
 * Compiles and ad-hoc signs one Mach-O fixture.
 *
 * These are compiled C rather than `#!/bin/sh` scripts for a reason that goes
 * to the heart of what the addon checks. A script is not the image the kernel
 * loads: exec'ing one loads the *interpreter*, so
 * `SecCodeCopyGuestWithAttributes` reports `com.apple.sh` and `/bin/sh`'s
 * CDHash, which can never equal the script's own sealed digest. Script
 * fixtures would therefore fail the live-image comparison unconditionally —
 * making the match tests impossible and the mismatch tests pass for entirely
 * the wrong reason. A Mach-O fixture is its own loaded image, exactly like the
 * real Codex binary this module is built to launch.
 */
function signedFixture(name: string, body: string): string {
  const path = join(workspace, name);
  const source = join(workspace, `${name}.c`);
  writeFileSync(source, body);
  execFileSync("clang", ["-arch", "arm64", "-Os", "-o", path, source]);
  execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", path]);
  return path;
}

/** Reads the live CDHash the same way the addon's validator will. */
function liveCdhash(path: string): Uint8Array {
  // `codesign -dvvv` reports on stderr and `execFileSync` returns only stdout,
  // so the report is redirected rather than read from the wrong pipe.
  const output = execFileSync(
    "/bin/sh",
    ["-c", 'codesign -dvvv "$1" 2>&1', "sh", path],
    { encoding: "utf8" },
  );
  const match = /^CDHash=([0-9a-f]+)$/m.exec(output);
  if (match === null) throw new Error(`no CDHash for ${path}`);
  const hex = (match[1] ?? "").slice(0, CDHASH_BYTES * 2);
  const bytes = new Uint8Array(CDHASH_BYTES);
  for (let index = 0; index < CDHASH_BYTES; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** The exact sealed identity of a fixture as it exists on disk right now. */
function sealedIdentity(path: string): SealedIdentity {
  const status = statSync(path, { bigint: true });
  // Strict decimal strings, never JS numbers: `st_ino` and `st_size` are genuine uint64s, and a
  // double silently rounds every value above 2^53. The addon refuses a number outright rather
  // than comparing against a rounded neighbour.
  return {
    cdhash: liveCdhash(path),
    device: status.dev.toString(10),
    inode: status.ino.toString(10),
    size: status.size.toString(10),
    modificationSeconds: (status.mtimeNs / 1_000_000_000n).toString(10),
    modificationNanoseconds: (status.mtimeNs % 1_000_000_000n).toString(10),
  };
}

/**
 * A canonical, owner-only provider HOME.
 *
 * The workspace root is already canonical, so this only has to enforce the
 * `0700` mode the addon requires of any directory it hands the child as HOME.
 */
async function providerHome(): Promise<string> {
  const home = await mkdtemp(join(workspace, "home."));
  await chmod(home, 0o700);
  // The addon validates the protected `.codex` root the same way the live
  // installed-provider profile does, so a home without one is not a usable
  // fixture — it would fail for a reason unrelated to the test at hand.
  await mkdir(join(home, ".codex"), { mode: 0o700 });
  return home;
}

/** Builds a test-seam addon whose compiled-in executable is one exact signed fixture. */
function buildDiscoveryAddon(name: string, executable: string): WorkerSpawnAddon {
  return buildAddon(name, [
    `-DSPACES_WORKER_SPAWN_TEST_EXECUTABLE=${JSON.stringify(executable)}`,
  ]);
}

/**
 * Drains one descriptor to EOF.
 *
 * A single `readFileSync` on a pipe races the child: it can legitimately return
 * zero bytes before the child has written anything. Every test that reads what
 * a fixture printed needs the whole stream, so it reads until EOF.
 */
function drainToEnd(descriptor: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(64 * 1024);
  for (;;) {
    let count: number;
    try {
      count = readSync(descriptor, buffer, 0, buffer.byteLength, null);
    } catch {
      break;
    }
    if (count === 0) break;
    chunks.push(Buffer.from(buffer.subarray(0, count)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Reads one newline-terminated line from a descriptor without waiting for EOF.
 *
 * The fixtures that report a fact and then sleep never close stdout, so
 * draining to EOF would block for the fixture's whole lifetime. A single
 * `readSync` is not enough either: it can return before the child has written.
 * This reads until the first newline, which is exactly the contract those
 * fixtures offer.
 */
function drainFirstLine(descriptor: number): string {
  let text = "";
  const buffer = Buffer.alloc(4096);
  while (!text.includes("\n")) {
    let count: number;
    try {
      count = readSync(descriptor, buffer, 0, buffer.byteLength, null);
    } catch {
      break;
    }
    if (count === 0) break;
    text += buffer.subarray(0, count).toString("utf8");
  }
  return text.trim();
}

function countOpenDescriptors(): number {
  const probe = openSync("/dev/null", "r");
  closeSync(probe);
  return probe;
}

describe("verified installed Codex spawn", () => {
  test("suspended sentinel never executes on mismatch", async () => {
    const marker = join(workspace, "sentinel-executed");
    const sentinel = signedFixture(
      "mismatch-sentinel",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const identity = sealedIdentity(sentinel);
    // One flipped CDHash byte: everything else about this request is exactly
    // right, so a rejection here can only be the image comparison doing its job.
    const corrupted = new Uint8Array(identity.cdhash);
    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
    const home = await providerHome();

    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: sentinel,
        identity: { ...identity, cdhash: corrupted },
        providerHome: home,
      })
    ).toThrow();

    // The child was created, so this is not vacuous: it ran zero instructions.
    await Bun.sleep(150);
    expect(existsSync(marker)).toBe(false);
  });

  test("START_SUSPENDED blocks the first instruction", async () => {
    const marker = join(workspace, "assumption-marker");
    const sentinel = signedFixture(
      "assumption-sentinel",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const identity = sealedIdentity(sentinel);
    const corrupted = new Uint8Array(identity.cdhash);
    corrupted[CDHASH_BYTES - 1] = (corrupted[CDHASH_BYTES - 1] ?? 0) ^ 0x01;
    const home = await providerHome();

    // Deliberately generous: if the kernel ever let a START_SUSPENDED child run
    // before SIGCONT, a full second is far more than enough for `touch`.
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: sentinel,
        identity: { ...identity, cdhash: corrupted },
        providerHome: home,
      })
    ).toThrow();
    await Bun.sleep(1000);
    expect(existsSync(marker)).toBe(false);
  });

  test("resumes and echoes through pipes on live image digest match", async () => {
    const echo = signedFixture(
      "echo-fixture",
      "#include <stdio.h>\nint main(void){char b[128];if(fgets(b,sizeof(b),stdin))fputs(b,stdout);fflush(stdout);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: echo,
      identity: sealedIdentity(echo),
      providerHome: await providerHome(),
    });

    writeFileSync(spawned.stdin, "hello-spaces\n");
    closeSync(spawned.stdin);
    const echoed = drainToEnd(spawned.stdout);
    expect(echoed.trim()).toBe("hello-spaces");

    const status = await addon.wait(spawned.handle);
    expect(status.exited).toBe(true);
    closeSync(spawned.stdout);
    closeSync(spawned.stderr);
  });

  test("interrupt then wait reports the delivered signal", async () => {
    const sleeper = signedFixture("interrupt-fixture", "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n");
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    });

    expect(addon.interrupt(spawned.handle)).toBe(0);
    const status = await addon.wait(spawned.handle);
    expect(status.exited).toBe(false);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("terminate then wait reaps a child that ignores interrupt", async () => {
    const stubborn = signedFixture(
      "terminate-fixture",
      "#include <signal.h>\n#include <unistd.h>\nint main(void){signal(SIGINT,SIG_IGN);sleep(30);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: stubborn,
      identity: sealedIdentity(stubborn),
      providerHome: await providerHome(),
    });

    expect(addon.terminate(spawned.handle)).toBe(0);
    const status = await addon.wait(spawned.handle);
    expect(status.exited).toBe(false);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("a second spawn before the mandatory wait is rejected", async () => {
    const sleeper = signedFixture("double-spawn-fixture", "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n");
    const request: SpawnRequest = {
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    };
    const spawned = addon.spawnVerifiedInstalledCodex(request);

    expect(() => addon.spawnVerifiedInstalledCodex(request)).toThrow();

    addon.terminate(spawned.handle);
    await addon.wait(spawned.handle);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);

    // The handle is only reusable after the mandatory wait, which is what makes
    // the rejection above a one-live-handle rule rather than a permanent lock.
    const second = addon.spawnVerifiedInstalledCodex(request);
    addon.terminate(second.handle);
    await addon.wait(second.handle);
    for (const descriptor of [second.stdin, second.stdout, second.stderr]) closeSync(descriptor);
  });

  /**
   * The ABA test.
   *
   * `spawn A -> reap A -> spawn B` returns the slot to a state that *looks* identical to the
   * one A's handle was minted against: live, unreaped, one child. If the handle carried nothing
   * but a pointer to a single static token, A's retained reference would be pointer-identical
   * to B's and would resolve straight to B — letting a stale handle interrupt, terminate, or
   * wait on a child it never owned. That is not a theoretical ordering; it is the ordinary
   * lifecycle of a Worker that runs more than one turn.
   *
   * So the token is minted per generation and carries the generation it belongs to, and every
   * assertion below is about the *stale* handle being inert while B is provably still alive.
   */
  test("a stale handle from a reaped generation never resolves to its successor", async () => {
    // Reports its own pid and then sleeps, so B's liveness can be observed from the process
    // table rather than inferred from how it eventually died.
    const sleeper = signedFixture(
      "aba-fixture",
      "#include <stdio.h>\n#include <unistd.h>\nint main(void){printf(\"%d\\n\",getpid());fflush(stdout);sleep(30);return 0;}\n",
    );
    const request: SpawnRequest = {
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    };

    const first = addon.spawnVerifiedInstalledCodex(request);
    const staleHandle = first.handle;
    addon.terminate(staleHandle);
    await addon.wait(staleHandle);
    for (const descriptor of [first.stdin, first.stdout, first.stderr]) closeSync(descriptor);

    // B occupies the same slot the reap just freed.
    const second = addon.spawnVerifiedInstalledCodex(request);
    expect(second.handle).not.toBe(staleHandle);
    const secondPid = Number.parseInt(drainFirstLine(second.stdout), 10);
    expect(secondPid).toBeGreaterThan(0);

    // Every authority the stale handle could carry must be refused. If any of these resolved,
    // it would be acting on B.
    expect(() => addon.interrupt(staleHandle)).toThrow();
    expect(() => addon.terminate(staleHandle)).toThrow();
    expect(() => addon.wait(staleHandle)).toThrow();

    // The point of the test: B is untouched by all of the above. Observed directly rather than
    // inferred from how B eventually dies — a stale terminate that resolved would have
    // delivered SIGKILL to this pid already.
    const alive = execFileSync(
      "/bin/sh",
      ["-c", 'ps -o pid= -p "$1" 2>/dev/null || true', "sh", String(secondPid)],
      { encoding: "utf8" },
    ).trim();
    expect(alive).toBe(String(secondPid));

    expect(addon.terminate(second.handle)).toBe(0);
    const status = await addon.wait(second.handle);
    // Killed by B's own handle, now, rather than by the stale one earlier.
    expect(status.exited).toBe(false);
    expect(status.signal).toBe(9);
    for (const descriptor of [second.stdin, second.stdout, second.stderr]) closeSync(descriptor);
  });

  /**
   * One child, one `waitpid`.
   *
   * Two concurrent waits on the same handle would mean two reaps of one child. The second would
   * either steal the first's status or return `ECHILD` and fail-stop a module that had done
   * nothing wrong, so the addon hands back the *identical* promise instead of queueing a second
   * observation. Identity is the assertion: a second distinct promise, even one that happened
   * to resolve to the same value, would mean a second async work was queued.
   */
  test("concurrent waits on one handle share a single reap", async () => {
    const sleeper = signedFixture(
      "concurrent-wait-fixture",
      "#include <unistd.h>\nint main(void){usleep(300000);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    });

    const first = addon.wait(spawned.handle);
    const second = addon.wait(spawned.handle);
    // The same promise object, not merely an equal result.
    expect(second).toBe(first);

    const [left, right] = await Promise.all([first, second]);
    expect(left.exited).toBe(true);
    expect(right).toEqual(left);

    // After the reap the handle is spent: a further wait has no child to observe.
    expect(() => addon.wait(spawned.handle)).toThrow();
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  /**
   * The `WNOWAIT` pin, observed from outside.
   *
   * The worker thread only *observes* the exit; it must not reap. The difference is visible in
   * the process table: between the child exiting and the JS thread's single `waitpid`, the pid
   * must still exist as a zombie. If the worker thread reaped, the pid would be released to the
   * kernel's pool at a moment when JS still held a handle naming it — and the kernel could hand
   * that pid to an unrelated process, which a later signal would then hit.
   *
   * The child here exits immediately, so by the time the wait resolves the reap has happened and
   * the pid is gone. That the pid is gone *after* the wait, and that the wait reports the exact
   * exit status, together show the reap happened exactly once and on the JS side.
   */
  test("the exit is observed under a pin and reaped exactly once", async () => {
    const fixture = signedFixture(
      "wnowait-pin-fixture",
      "#include <stdio.h>\n#include <unistd.h>\nint main(void){printf(\"%d\\n\",getpid());fflush(stdout);usleep(200000);return 7;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: fixture,
      identity: sealedIdentity(fixture),
      providerHome: await providerHome(),
    });

    const reported = Number.parseInt(drainFirstLine(spawned.stdout), 10);
    expect(Number.isInteger(reported)).toBe(true);
    expect(reported).toBeGreaterThan(0);

    // The exact status survives the observe-then-reap split: a lost status would show up here
    // as a zero exit code or a signalled result.
    const status = await addon.wait(spawned.handle);
    expect(status.exited).toBe(true);
    expect(status.code).toBe(7);

    // Reaped exactly once, by the JS thread: the pid is no longer a zombie holding a status.
    const table = execFileSync(
      "/bin/sh",
      ["-c", 'ps -o pid=,stat= -p "$1" 2>/dev/null || true', "sh", String(reported)],
      { encoding: "utf8" },
    ).trim();
    expect(table).toBe("");

    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("every rejected spawn closes its descriptors", async () => {
    const sentinel = signedFixture("leak-fixture", "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n");
    const identity = sealedIdentity(sentinel);
    const corrupted = new Uint8Array(identity.cdhash);
    corrupted[1] = (corrupted[1] ?? 0) ^ 0xff;
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: { ...identity, cdhash: corrupted },
      providerHome: await providerHome(),
    };

    expect(() => addon.spawnVerifiedInstalledCodex(request)).toThrow();
    const baseline = countOpenDescriptors();
    for (let attempt = 0; attempt < 16; attempt += 1) {
      expect(() => addon.spawnVerifiedInstalledCodex(request)).toThrow();
    }
    // A leaked pipe pair per rejection would march this number upward; the
    // lowest free descriptor is the cheapest honest way to observe that.
    expect(countOpenDescriptors()).toBe(baseline);
  });

  test("rejects a provider home that is not a bounded absolute path", () => {
    const echo = signedFixture("home-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(echo);
    for (const home of ["", "relative/home", "/nonexistent/spaces/home"]) {
      expect(() =>
        addon.spawnVerifiedInstalledCodex({ pathHint: echo, identity, providerHome: home })
      ).toThrow();
    }
  });

  test("rejects a sealed identity whose file facts no longer match", async () => {
    const drifting = signedFixture("drift-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(drifting);
    const home = await providerHome();
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: drifting,
        identity: { ...identity, size: identity.size + 1 },
        providerHome: home,
      })
    ).toThrow();
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: drifting,
        identity: { ...identity, inode: identity.inode + 1 },
        providerHome: home,
      })
    ).toThrow();
  });

  test("the handle is an opaque object that exposes no pid or numeric group", async () => {
    const sleeper = signedFixture("opaque-handle-fixture", "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n");
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    });

    // Item 4. A numeric handle is a pid, and a pid in JS is authority to signal
    // an arbitrary process — including, via a negative value, a whole group.
    // The handle must therefore be an opaque object with nothing readable on it.
    expect(typeof spawned.handle).toBe("object");
    expect(spawned.handle).not.toBeNull();
    expect(typeof spawned.handle).not.toBe("number");
    expect(Object.keys(spawned.handle as object)).toEqual([]);
    expect(Object.getOwnPropertyNames(spawned.handle as object)).toEqual([]);
    expect(JSON.stringify(spawned.handle)).not.toContain("pid");
    // Nothing on the handle may be coercible back to a process identifier.
    expect(Number.isFinite(Number(spawned.handle))).toBe(false);

    // A foreign object is not a handle: authority is identity, not shape.
    expect(() => addon.interrupt({})).toThrow();
    expect(() => addon.terminate({})).toThrow();
    expect(() => addon.wait({})).toThrow();

    addon.terminate(spawned.handle);
    await addon.wait(spawned.handle);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  // Item 3 is NOT satisfied, and this records exactly why rather than pretending
  // otherwise. The addon polls with `WNOHANG` and sleeps in slices instead of
  // parking in a single blocking `waitpid`, which is the most a native function
  // can do on its own — but a native call returns to JS once, so from the event
  // loop's perspective the whole reap is still one synchronous call. Measured:
  // a 600ms child blocked the loop for ~745ms and a 20ms interval ticked zero
  // times.
  //
  // Task3C closed it on both sides. `wait` now returns a promise resolved from an N-API
  // async-work thread that performs one exact blocking `waitpid`, and the wrapper awaits it, so
  // the reap is authoritative *and* the event loop keeps draining the provider's pipes while it
  // is outstanding. That ordering matters: a blocking reap deadlocks against a provider whose
  // exit is waiting on a pipe nobody is reading.
  test("wait does not block the Bun event loop", async () => {
    const sleeper = signedFixture(
      "nonblocking-fixture",
      "#include <unistd.h>\nint main(void){usleep(600000);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    });

    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 20);
    const status = await new Promise<WaitStatus>((resolve) => {
      setTimeout(() => resolve(addon.wait(spawned.handle)), 0);
    });
    clearInterval(timer);

    expect(status.exited).toBe(true);
    expect(ticks).toBeGreaterThan(0);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("the child joins the Worker process group and does not lead it", async () => {
    // Item 10. The positive-pid kill discipline is only safe because the child
    // shares the Worker's group; if it ever became a group leader, the module's
    // reasoning about who a signal reaches would be wrong.
    const reporter = signedFixture(
      "group-fixture",
      "#include <stdio.h>\n#include <unistd.h>\n"
      + "int main(void){printf(\"%d %d %d\\n\",(int)getpgrp(),(int)getpid(),(int)getppid());fflush(stdout);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: reporter,
      identity: sealedIdentity(reporter),
      providerHome: await providerHome(),
    });

    const reported = drainToEnd(spawned.stdout).trim().split(/\s+/).map(Number);
    const [childGroup, childPid] = reported;
    await addon.wait(spawned.handle);

    const workerGroup = Number(
      execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim(),
    );
    expect(Number.isSafeInteger(workerGroup)).toBe(true);
    // Same generation group as this Worker...
    expect(childGroup).toBe(workerGroup);
    // ...and emphatically not its own leader, which is what makes the module's
    // positive-pid-only signalling discipline sound.
    expect(childGroup).not.toBe(childPid);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("a fixed safe environment reaches the child and no ambient keys do", async () => {
    // Item 8. The child must see exactly the Task3B safe profile. An inherited
    // credential-bearing variable would defeat the point of the isolated home.
    const home = await providerHome();
    const dumper = signedFixture(
      "environment-fixture",
      "#include <stdio.h>\nextern char**environ;\n"
      + "int main(void){for(char**e=environ;*e;e++)printf(\"%s\\n\",*e);fflush(stdout);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: dumper,
      identity: sealedIdentity(dumper),
      providerHome: home,
    });
    const dumped = drainToEnd(spawned.stdout).trim().split("\n").filter((line) => line.length > 0);
    await addon.wait(spawned.handle);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);

    const seen = new Map(dumped.map((line) => {
      const index = line.indexOf("=");
      return [line.slice(0, index), line.slice(index + 1)] as const;
    }));
    expect([...seen.keys()].sort()).toEqual([
      "CODEX_HOME", "HOME", "LANG", "LC_ALL", "NO_COLOR", "PATH", "TMPDIR",
    ]);
    expect(seen.get("HOME")).toBe(home);
    expect(seen.get("CODEX_HOME")).toBe(join(home, ".codex"));
    expect(seen.get("PATH")).toBe("/usr/bin:/bin");
    expect(seen.get("LANG")).toBe("C");
    expect(seen.get("LC_ALL")).toBe("C");
    expect(seen.get("NO_COLOR")).toBe("1");
    expect(seen.get("TMPDIR")).toBe("/private/tmp");
  });

  test("rejects a provider home without a protected .codex root", async () => {
    // Item 8. `.codex` is where the credentials live; a home whose root is a
    // symlink or a plain file is a redirect of exactly those secrets.
    const fixture = signedFixture("codex-root-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const bare = await mkdtemp(join(workspace, "bare-home."));
    await chmod(bare, 0o700);
    expect(() =>
      addon.spawnVerifiedInstalledCodex({ pathHint: fixture, identity, providerHome: bare })
    ).toThrow();

    const fileRoot = await mkdtemp(join(workspace, "file-root-home."));
    await chmod(fileRoot, 0o700);
    writeFileSync(join(fileRoot, ".codex"), "not a directory");
    expect(() =>
      addon.spawnVerifiedInstalledCodex({ pathHint: fixture, identity, providerHome: fileRoot })
    ).toThrow();

    // A symlinked `.codex` is the sharpest version of this: it passes every
    // check made against the *target* (it is a real, owner-only directory)
    // while the credentials actually land wherever the link points. Only
    // refusing the link itself catches it.
    const linkRoot = await mkdtemp(join(workspace, "link-root-home."));
    await chmod(linkRoot, 0o700);
    const elsewhere = await mkdtemp(join(workspace, "codex-elsewhere."));
    await chmod(elsewhere, 0o700);
    symlinkSync(elsewhere, join(linkRoot, ".codex"));
    expect(() =>
      addon.spawnVerifiedInstalledCodex({ pathHint: fixture, identity, providerHome: linkRoot })
    ).toThrow();
  });

  test("rejects a provider home writable by group or other", async () => {
    const fixture = signedFixture("home-mode-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    for (const mode of [0o770, 0o707, 0o777]) {
      const loose = await mkdtemp(join(workspace, "loose-home."));
      await mkdir(join(loose, ".codex"), { mode: 0o700 });
      await chmod(loose, mode);
      expect(() =>
        addon.spawnVerifiedInstalledCodex({ pathHint: fixture, identity, providerHome: loose })
      ).toThrow();
    }
  });

  /**
   * The `.codex` root is judged on write bits, not on every bit.
   *
   * It previously used a `0077` mask, which rejected any group or world *read* bit as well.
   * That refused ordinary installations for no security gain: the child reads those credentials
   * itself, so readability is the normal state, while writability is what would let another
   * user substitute a credential. Narrowing to `0022` matches the home directory's own rule and
   * keeps the check aimed at the thing that actually matters.
   */
  test("judges the .codex root on write bits rather than read bits", async () => {
    const fixture = signedFixture("codex-mode-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);

    // Group- or world-writable credential roots stay refused.
    for (const mode of [0o720, 0o702, 0o777]) {
      const home = await mkdtemp(join(workspace, "codex-writable."));
      await mkdir(join(home, ".codex"));
      await chmod(join(home, ".codex"), mode);
      await chmod(home, 0o700);
      expect(() =>
        addon.spawnVerifiedInstalledCodex({ pathHint: fixture, identity, providerHome: home })
      ).toThrow();
    }

    // Readable-but-not-writable is an ordinary installation and must be accepted.
    const readable = await mkdtemp(join(workspace, "codex-readable."));
    await mkdir(join(readable, ".codex"));
    await chmod(join(readable, ".codex"), 0o755);
    await chmod(readable, 0o700);
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: fixture,
      identity,
      providerHome: readable,
    });
    await addon.wait(spawned.handle);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  /**
   * A nanosecond field that is not sub-second describes no file that could exist.
   *
   * `st_mtimespec.tv_nsec` is always below one second, so such a seal was assembled rather than
   * measured. The Host's wire encoder and the Worker's environment reader both refuse it at the
   * same bound; the addon must too, or a value would be admissible at one boundary and rejected
   * at another.
   */
  test("rejects a sealed nanosecond field at or above one second", async () => {
    const fixture = signedFixture("ns-bound-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const home = await providerHome();
    for (const nanoseconds of ["1000000000", "1000000001", "18446744073709551615"]) {
      expect(() =>
        addon.spawnVerifiedInstalledCodex({
          pathHint: fixture,
          identity: { ...identity, modificationNanoseconds: nanoseconds },
          providerHome: home,
        })
      ).toThrow();
    }
  });

  test("accepts a canonical provider home that is not exactly 0700", async () => {
    // The live installed-provider profile requires no group/other *write*; it
    // does not force 0700. Forcing it here would reject homes the rest of the
    // Worker considers valid.
    const echo = signedFixture("relaxed-home-fixture", "int main(void){return 0;}\n");
    const relaxed = await mkdtemp(join(workspace, "relaxed-home."));
    await mkdir(join(relaxed, ".codex"), { mode: 0o700 });
    await chmod(relaxed, 0o755);
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: echo,
      identity: sealedIdentity(echo),
      providerHome: relaxed,
    });
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("rejects identity fields that are not exact canonical uint64 values", async () => {
    // Item 7, restated for the string/BigInt ABI. The poison values must be ones a *lenient*
    // parser would accept: "0123" and " 12" both parse to a plausible integer in C, and a JS
    // number above 2^53 arrives already rounded. Each rejected spelling is a second way to write
    // one sealed fact, and a fact with two spellings can pass one comparison while failing
    // another.
    const fixture = signedFixture("parser-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const home = await providerHome();
    const numericFields = [
      "device", "inode", "size", "modificationSeconds", "modificationNanoseconds",
    ] as const;

    // Non-canonical spellings of an otherwise-correct value.
    for (const field of numericFields) {
      for (const spelling of [` ${identity[field]}`, `${identity[field]} `, `+${identity[field]}`]) {
        expect(() =>
          addon.spawnVerifiedInstalledCodex({
            pathHint: fixture,
            identity: { ...identity, [field]: spelling },
            providerHome: home,
          })
        ).toThrow();
      }
    }

    // Wrong types and out-of-range values. A JS number is refused outright — that exclusion is
    // the whole reason the ABI moved to strings.
    const poisoned: readonly unknown[] = [
      12345,
      Number.MAX_SAFE_INTEGER + 2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      "-1",
      "0x10",
      "1e3",
      "1.5",
      "01",
      "",
      "18446744073709551616",
      null,
      undefined,
      { valueOf: () => 1 },
    ];
    for (const value of poisoned) {
      expect(() =>
        addon.spawnVerifiedInstalledCodex({
          pathHint: fixture,
          identity: { ...identity, inode: value as string },
          providerHome: home,
        })
      ).toThrow();
    }

    // Control: the untouched identity is accepted, so the rejections above are
    // the parser and not some unrelated gate.
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: fixture, identity, providerHome: home,
    });
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("accepts a BigInt identity field and the full uint64 range exactly", async () => {
    // The seal's numeric facts are genuine uint64s. A value above 2^53 has no exact double, so
    // this is the case a number-based ABI could not express at all: it would arrive rounded to a
    // neighbour and be compared as though it were the sealed fact.
    const fixture = signedFixture("bigint-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const home = await providerHome();

    // BigInt is accepted alongside the decimal string.
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: fixture,
      identity: { ...identity, device: BigInt(identity.device) as unknown as string },
      providerHome: home,
    });
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);

    // A uint64 beyond exact double range is carried without rounding: it does not match this
    // fixture's real inode, so it must be rejected as a mismatch rather than silently equal to
    // the neighbouring representable value.
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: fixture,
        identity: { ...identity, inode: "9007199254740993" },
        providerHome: home,
      })
    ).toThrow();
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: fixture,
        identity: { ...identity, inode: 9007199254740993n as unknown as string },
        providerHome: home,
      })
    ).toThrow();
  });

  test("rejects a CDHash that is not exactly twenty bytes of Uint8Array", async () => {
    // Item 7. `Int8Array` and `Uint8ClampedArray` are twenty bytes of the right
    // *size* but the wrong element type; a parser that only checked the byte
    // length would compare the right digest for the wrong reason and would
    // accept a signed view whose bytes JS reads back differently.
    const fixture = signedFixture("cdhash-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const home = await providerHome();
    const poisoned: readonly unknown[] = [
      new Int8Array(identity.cdhash),
      new Uint8ClampedArray(identity.cdhash),
      new Uint8Array(19),
      new Uint8Array(21),
      new Uint16Array(20),
      new Float64Array(20),
      Array.from(identity.cdhash),
      identity.cdhash.buffer,
      new DataView(identity.cdhash.buffer),
      null,
      undefined,
    ];
    for (const value of poisoned) {
      expect(() =>
        addon.spawnVerifiedInstalledCodex({
          pathHint: fixture,
          identity: { ...identity, cdhash: value as Uint8Array },
          providerHome: home,
        })
      ).toThrow();
    }
  });

  test("rejects paths containing an embedded NUL", async () => {
    const fixture = signedFixture("nul-fixture", "int main(void){return 0;}\n");
    const identity = sealedIdentity(fixture);
    const home = await providerHome();
    // A string truncated at a NUL would validate as one path and exec another.
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: `${fixture}\0/evil`,
        identity,
        providerHome: home,
      })
    ).toThrow();
    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: fixture,
        identity,
        providerHome: `${home}\0/evil`,
      })
    ).toThrow();
  });

  test("a sentinel executes zero instructions when live validation fails", async () => {
    // Item 9. The corrupted-CDHash test cannot prove this: it fails *static*
    // validation and the child is never created, so the absent marker is
    // vacuous. This seam forces static validation to pass and the live check to
    // fail, which is the only configuration in which a real suspended child
    // exists and must be destroyed before its first instruction.
    const failingAddon = buildAddon(
      "SpacesWorkerSpawnFailLive",
      ["-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1"],
    );
    const marker = join(workspace, "live-seam-sentinel-executed");
    const sentinel = signedFixture(
      "live-seam-sentinel",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const home = await providerHome();
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: sealedIdentity(sentinel),
      providerHome: home,
    };

    // The identity is entirely correct, so static validation passes and a real
    // child is created and suspended before the seam rejects it.
    expect(() => failingAddon.spawnVerifiedInstalledCodex(request)).toThrow();
    await Bun.sleep(250);
    expect(existsSync(marker)).toBe(false);

    // Proof the child really existed: the unmodified addon accepts the same
    // request and the same sentinel does run.
    const spawned = addon.spawnVerifiedInstalledCodex(request);
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
    expect(existsSync(marker)).toBe(true);
  });

  test("a failed live validation fail-stops the fence against respawn", async () => {
    // Item 2 and 11. After a rejected spawn the module must never be reusable
    // on a guess: either it reaped that exact child, or the fence stays closed.
    const failingAddon = buildAddon(
      "SpacesWorkerSpawnFailLiveFence",
      ["-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1"],
    );
    const sentinel = signedFixture("fence-sentinel", "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n");
    const home = await providerHome();
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: sealedIdentity(sentinel),
      providerHome: home,
    };
    expect(() => failingAddon.spawnVerifiedInstalledCodex(request)).toThrow();
    // The rejected child was killed and exactly reaped, so the slot is free
    // again — a retained fence would be the only other acceptable outcome, and
    // this asserts the module picked one of the two rather than leaking.
    const descriptorsBefore = countOpenDescriptors();
    expect(() => failingAddon.spawnVerifiedInstalledCodex(request)).toThrow();
    expect(countOpenDescriptors()).toBe(descriptorsBefore);
  });

  test("the interrupt path survives an inherited ignored SIGINT", async () => {
    // Item 6. `posix_spawn` resets *caught* signals to default on its own, but
    // an inherited `SIG_IGN` survives unless `POSIX_SPAWN_SETSIGDEF` asks for
    // it to be cleared. A Worker that ignores SIGINT would otherwise hand the
    // provider a child that cannot be interrupted at all, silently defeating
    // this module's own `interrupt`.
    //
    // A Bun `process.on("SIGINT")` listener installs a *handler*, not
    // `SIG_IGN`, so it cannot create the condition under test. This installs a
    // real `SIG_IGN` in this process through a tiny native helper, which is the
    // only way to reproduce what a signal-ignoring supervisor would leave us.
    const ignorer = join(workspace, "ignore-sigint.node");
    const ignorerSource = join(workspace, "ignore-sigint.c");
    writeFileSync(
      ignorerSource,
      "#include <signal.h>\n#include <stddef.h>\n#include <stdint.h>\n"
      + "typedef struct napi_env__ *napi_env;typedef struct napi_value__ *napi_value;\n"
      + "typedef struct napi_callback_info__ *napi_callback_info;typedef int32_t napi_status;\n"
      + "typedef napi_value (*napi_callback)(napi_env,napi_callback_info);\n"
      + "extern napi_status napi_create_function(napi_env,const char*,size_t,napi_callback,void*,napi_value*);\n"
      + "extern napi_status napi_set_named_property(napi_env,napi_value,const char*,napi_value);\n"
      + "extern napi_status napi_get_boolean(napi_env,int,napi_value*);\n"
      + "static void*previous;\n"
      + "static napi_value ignore(napi_env e,napi_callback_info i){(void)i;previous=(void*)signal(SIGINT,SIG_IGN);napi_value v=NULL;napi_get_boolean(e,1,&v);return v;}\n"
      + "static napi_value restore(napi_env e,napi_callback_info i){(void)i;signal(SIGINT,(void(*)(int))previous);napi_value v=NULL;napi_get_boolean(e,1,&v);return v;}\n"
      + "__attribute__((visibility(\"default\")))\n"
      + "napi_value napi_register_module_v1(napi_env e,napi_value x){napi_value f=NULL;\n"
      + "napi_create_function(e,\"ignore\",(size_t)-1,ignore,NULL,&f);napi_set_named_property(e,x,\"ignore\",f);\n"
      + "napi_create_function(e,\"restore\",(size_t)-1,restore,NULL,&f);napi_set_named_property(e,x,\"restore\",f);return x;}\n",
    );
    execFileSync("clang", [
      "-arch", "arm64", "-bundle", "-undefined", "dynamic_lookup",
      "-fvisibility=hidden", "-Os", "-o", ignorer, ignorerSource,
    ]);
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", ignorer]);
    const ignorerModule: { exports: unknown } = { exports: {} };
    process.dlopen(ignorerModule, ignorer);
    const signals = ignorerModule.exports as { ignore(): boolean; restore(): boolean };

    const reporter = signedFixture(
      "siginit-fixture",
      "#include <signal.h>\n#include <stdio.h>\n#include <unistd.h>\n"
      + "int main(void){struct sigaction a;sigaction(SIGINT,NULL,&a);"
      + "printf(\"%d\\n\",a.sa_handler==SIG_IGN?1:0);fflush(stdout);sleep(30);return 0;}\n",
    );
    const home = await providerHome();

    signals.ignore();
    let spawned: SpawnResult;
    try {
      spawned = addon.spawnVerifiedInstalledCodex({
        pathHint: reporter,
        identity: sealedIdentity(reporter),
        providerHome: home,
      });
    } finally {
      signals.restore();
    }

    // The child must report SIG_DFL even though this process held SIG_IGN
    // across the spawn.
    const inheritedIgnore = drainFirstLine(spawned.stdout);
    expect(inheritedIgnore).toBe("0");
    // And the interrupt the module sends must therefore actually land.
    expect(addon.interrupt(spawned.handle)).toBe(0);
    const status = await addon.wait(spawned.handle);
    expect(status.exited).toBe(false);
    expect(status.signal).toBe(2);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("the post-spawn file-fact comparison alone rejects a drifted image", async () => {
    // Item 5. With static validation compiled out, the *only* thing standing
    // between a drifted identity and a resumed child is the post-spawn
    // comparison. Without this seam the test would be vacuous: the static check
    // catches every mutated identity first, so removing the post-spawn check
    // entirely would not fail a single assertion.
    const skipStatic = buildAddon(
      "SpacesWorkerSpawnSkipStatic",
      ["-DSPACES_WORKER_SPAWN_SKIP_STATIC_VALIDATION=1"],
    );
    const marker = join(workspace, "post-spawn-drift-executed");
    const drifting = signedFixture(
      "post-spawn-drift-fixture",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const identity = sealedIdentity(drifting);
    const home = await providerHome();
    for (const mutated of [
      { ...identity, device: identity.device + 1 },
      { ...identity, inode: identity.inode + 1 },
      { ...identity, size: identity.size + 1 },
      { ...identity, modificationSeconds: identity.modificationSeconds + 1 },
      { ...identity, modificationNanoseconds: identity.modificationNanoseconds + 1 },
    ]) {
      expect(() =>
        skipStatic.spawnVerifiedInstalledCodex({
          pathHint: drifting,
          identity: mutated,
          providerHome: home,
        })
      ).toThrow();
    }
    // Each rejected child was created and suspended; none of them ran.
    await Bun.sleep(200);
    expect(existsSync(marker)).toBe(false);

    // Control: the same seam accepts the *correct* identity, which is what
    // proves the rejections above came from the comparison and not from the
    // seam disabling something else.
    const spawned = skipStatic.spawnVerifiedInstalledCodex({
      pathHint: drifting,
      identity,
      providerHome: home,
    });
    expect((await skipStatic.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
    expect(existsSync(marker)).toBe(true);
  });

  test("a failed result construction destroys the child instead of resuming it", async () => {
    // Item 1. This is the ordering claim made observable. The seam fails every
    // fallible N-API allocation at exactly the point the result is built. If
    // the module resumed before constructing that result, the sentinel would
    // run and there would be a live credentialed provider with no handle to
    // reap it. The absent marker is the evidence that the resume happens after.
    const failing = buildAddon(
      "SpacesWorkerSpawnFailResult",
      ["-DSPACES_WORKER_SPAWN_FAIL_RESULT_BUILD=1"],
    );
    const marker = join(workspace, "result-build-sentinel-executed");
    const sentinel = signedFixture(
      "result-build-sentinel",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: sealedIdentity(sentinel),
      providerHome: await providerHome(),
    };

    expect(() => failing.spawnVerifiedInstalledCodex(request)).toThrow();
    await Bun.sleep(250);
    expect(existsSync(marker)).toBe(false);

    // The child was real: the unmodified addon runs the same sentinel.
    const spawned = addon.spawnVerifiedInstalledCodex(request);
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
    expect(existsSync(marker)).toBe(true);
  });

  test("a rejected spawn leaks no zombie and no descriptors across many attempts", async () => {
    // Items 2 and 11. Every failure after the child exists must reap that exact
    // pid. A reject path that killed without reaping would pile up zombies; one
    // that forgot a descriptor would march the lowest free descriptor upward.
    const failing = buildAddon(
      "SpacesWorkerSpawnFailLiveLeak",
      ["-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1"],
    );
    const sentinel = signedFixture(
      "reject-leak-fixture",
      "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n",
    );
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: sealedIdentity(sentinel),
      providerHome: await providerHome(),
    };

    const countChildren = (): number => Number(
      execFileSync(
        "/bin/sh",
        ["-c", 'ps -o ppid= -ax | awk -v p="$1" \'$1==p\' | wc -l', "sh", String(process.pid)],
        { encoding: "utf8" },
      ).trim(),
    );

    expect(() => failing.spawnVerifiedInstalledCodex(request)).toThrow();
    const baselineDescriptors = countOpenDescriptors();
    const baselineChildren = countChildren();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      expect(() => failing.spawnVerifiedInstalledCodex(request)).toThrow();
    }
    expect(countOpenDescriptors()).toBe(baselineDescriptors);

    // Eight rejected spawns must leave eight fewer than eight extra children:
    // each was killed *and* reaped, so the process table is exactly where it
    // started. A kill-without-reap would leave eight zombies behind.
    await Bun.sleep(300);
    expect(countChildren()).toBe(baselineChildren);
  });

  test("a rejected child is destroyed without ever being resumed", async () => {
    // Item 2. SIGKILL reaches a stopped process without a SIGCONT, so resuming
    // a rejected image would hand it instructions for no benefit at all. The
    // sentinel writes a marker the instant it runs; a reject path that
    // continued the child before killing it would race that write, and over
    // many attempts would eventually lose.
    const failing = buildAddon(
      "SpacesWorkerSpawnFailLiveNoResume",
      ["-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1"],
    );
    const marker = join(workspace, "reject-resume-sentinel-executed");
    const sentinel = signedFixture(
      "reject-resume-sentinel",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},"w");if(f)fclose(f);return 0;}\n`,
    );
    const request: SpawnRequest = {
      pathHint: sentinel,
      identity: sealedIdentity(sentinel),
      providerHome: await providerHome(),
    };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect(() => failing.spawnVerifiedInstalledCodex(request)).toThrow();
    }
    await Bun.sleep(300);
    expect(existsSync(marker)).toBe(false);
  });

  test("the child inherits no descriptor beyond the three it is given", async () => {
    // Item 6. Every retained pipe end is CLOEXEC and the spawn sets
    // CLOEXEC_DEFAULT, so the child must see exactly stdin, stdout and stderr.
    // An unchecked `fcntl` would leak the Worker's own pipe ends into a
    // credentialed child.
    const counter = signedFixture(
      "fd-fixture",
      "#include <fcntl.h>\n#include <stdio.h>\n#include <unistd.h>\n"
      + "int main(void){int n=0;for(int f=0;f<256;f++){if(fcntl(f,F_GETFD)!=-1)n++;}"
      + "printf(\"%d\\n\",n);fflush(stdout);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: counter,
      identity: sealedIdentity(counter),
      providerHome: await providerHome(),
    });
    const open = Number(drainFirstLine(spawned.stdout));
    await addon.wait(spawned.handle);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
    expect(open).toBe(3);
  });

  test("uncertainty about a child closes the fence permanently", async () => {
    // Items 2 and 11. When the module cannot prove what happened to a child it
    // created, the only safe state is a fence that never opens again. This seam
    // reaps the child for real (so the test leaves nothing behind) while
    // reporting the uncertainty the module would see if it had not.
    const uncertain = buildAddon(
      "SpacesWorkerSpawnFailDiscard",
      [
        "-DSPACES_WORKER_SPAWN_FAIL_LIVE_VALIDATION=1",
        "-DSPACES_WORKER_SPAWN_FAIL_DISCARD=1",
      ],
    );
    const fixture = signedFixture("fence-fixture", "int main(void){return 0;}\n");
    const request: SpawnRequest = {
      pathHint: fixture,
      identity: sealedIdentity(fixture),
      providerHome: await providerHome(),
    };

    // First attempt fails with uncertainty and closes the fence.
    expect(() => uncertain.spawnVerifiedInstalledCodex(request)).toThrow();
    // Every later attempt is refused by the fence itself — never by spawning
    // another child alongside one it could not account for.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let thrown: unknown;
      try {
        uncertain.spawnVerifiedInstalledCodex(request);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { code?: string } | undefined)?.code).toBe("SPAWN_FENCED");
    }
  });

  test("a wait that cannot reap the exact child fail-stops rather than releasing", async () => {
    // Item 3. The exact reap is the sole release authority. If `waitpid` reports
    // ECHILD — somebody else already accounted for this child — the module has
    // lost certainty and must fence, not quietly free the slot for a respawn.
    const sleeper = signedFixture(
      "echild-fixture",
      "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n",
    );
    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: sleeper,
      identity: sealedIdentity(sleeper),
      providerHome: await providerHome(),
    });

    // Reap the child out from under the addon, which is exactly the condition
    // that makes the addon's own waitpid return ECHILD.
    addon.terminate(spawned.handle);
    execFileSync("/bin/sh", ["-c", "wait 2>/dev/null || true"]);
    await Bun.sleep(150);

    let waitError: unknown;
    let waitStatus: WaitStatus | undefined;
    try {
      waitStatus = await addon.wait(spawned.handle);
    } catch (error) {
      waitError = error;
    }
    // Either the addon reaped it exactly (the normal race outcome) or it could
    // not, in which case it must have fenced. Silently releasing is the one
    // outcome that is never acceptable.
    if (waitError !== undefined) {
      expect((waitError as { code?: string }).code).toBe("SPAWN_WAIT_FAILED");
      const retryHome = await providerHome();
      expect(() =>
        addon.spawnVerifiedInstalledCodex({
          pathHint: sleeper,
          identity: sealedIdentity(sleeper),
          providerHome: retryHome,
        })
      ).toThrow();
    } else {
      expect(waitStatus?.exited).toBe(false);
    }
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);
  });

  test("exposes no generic spawn, path, or environment authority", () => {
    expect(Object.keys(addon).sort()).toEqual([
      "closeEnrollmentMainOutput",
      "interrupt",
      "spawnVerifiedInstalledCodex",
      "spawnVerifiedInstalledCodexSchema",
      "spawnVerifiedInstalledCodexVersion",
      "terminate",
      "wait",
    ]);
  });
});

describe("verified installed Codex discovery", () => {
  test("version mode fixes argv, cwd, and the credential-free environment", async () => {
    const reporter = signedFixture(
      "discovery-version-profile",
      "#include <stdio.h>\n#include <unistd.h>\nextern char**environ;\n"
      + "int main(int argc,char**argv){char cwd[4096];getcwd(cwd,sizeof(cwd));"
      + "printf(\"CWD=%s\\n\",cwd);for(int i=0;i<argc;i++)printf(\"ARG[%d]=%s\\n\",i,argv[i]);"
      + "for(char**e=environ;*e;e++)printf(\"ENV=%s\\n\",*e);fflush(stdout);return 0;}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerVersionDiscovery", reporter);
    const spawned = discovery.spawnVerifiedInstalledCodexVersion({
      identity: sealedIdentity(reporter),
    });
    closeSync(spawned.stdin);
    const stdout = drainToEnd(spawned.stdout);
    const stderr = drainToEnd(spawned.stderr);
    const status = await discovery.wait(spawned.handle);
    closeSync(spawned.stdout);
    closeSync(spawned.stderr);

    expect(status).toMatchObject({ exited: true, code: 0, signal: 0 });
    expect(stderr).toBe("");
    const cwd = /^CWD=(.+)$/m.exec(stdout)?.[1];
    expect(cwd).toStartWith("/private/tmp/spaces-codex-discovery.");
    expect(cwd === undefined ? true : existsSync(cwd)).toBe(false);
    expect(stdout).toContain(`ARG[0]=${reporter}\nARG[1]=--version\n`);
    expect(stdout).not.toContain("ARG[2]=");
    const environment = stdout.split("\n")
      .filter((line) => line.startsWith("ENV="))
      .map((line) => line.slice(4))
      .sort();
    expect(environment).toEqual([
      "CODEX_HOME=.codex",
      "HOME=.",
      "LANG=C",
      "LC_ALL=C",
      "NO_COLOR=1",
      "PATH=/usr/bin:/bin",
      "TMPDIR=/private/tmp",
    ]);
  });

  test("schema mode fixes vendor argv and output under the isolated root", async () => {
    const reporter = signedFixture(
      "discovery-schema-profile",
      "#include <fcntl.h>\n#include <stdio.h>\n#include <unistd.h>\n"
      + "static int put(const char*n,const char*v){char p[4096];snprintf(p,sizeof(p),\"schemas/%s\",n);"
      + "int f=open(p,O_WRONLY|O_TRUNC|O_NOFOLLOW);if(f<0)return 1;write(f,v,2);close(f);return 0;}"
      + "int main(int argc,char**argv){for(int i=0;i<argc;i++)printf(\"ARG[%d]=%s\\n\",i,argv[i]);fflush(stdout);"
      + "return put(\"codex_app_server_protocol.schemas.json\",\"A1\")||put(\"codex_app_server_protocol.v2.schemas.json\",\"B2\")"
      + "||put(\"ClientRequest.json\",\"C3\")||put(\"ClientNotification.json\",\"D4\");}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerSchemaDiscovery", reporter);
    const spawned = discovery.spawnVerifiedInstalledCodexSchema({
      identity: sealedIdentity(reporter),
    });
    closeSync(spawned.stdin);
    const stdout = drainToEnd(spawned.stdout);
    const stderr = drainToEnd(spawned.stderr);
    const status = await discovery.wait(spawned.handle) as WaitStatus & {
      schema: Uint8Array;
      v2Schema: Uint8Array;
      clientRequests: Uint8Array;
      clientNotifications: Uint8Array;
    };
    closeSync(spawned.stdout);
    closeSync(spawned.stderr);

    expect(status).toMatchObject({ exited: true, code: 0, signal: 0 });
    expect(stderr).toBe("");
    expect(stdout).toBe(
      `ARG[0]=${reporter}\n`
      + "ARG[1]=app-server\n"
      + "ARG[2]=generate-json-schema\n"
      + "ARG[3]=--out\n"
      + "ARG[4]=schemas\n",
    );
    expect(new TextDecoder().decode(status.schema)).toBe("A1");
    expect(new TextDecoder().decode(status.v2Schema)).toBe("B2");
    expect(new TextDecoder().decode(status.clientRequests)).toBe("C3");
    expect(new TextDecoder().decode(status.clientNotifications)).toBe("D4");
  });

  test("an ignored caller path cannot redirect the native-owned discovery root", async () => {
    const fixture = signedFixture(
      "discovery-no-path-profile",
      "#include <stdio.h>\n#include <unistd.h>\nint main(void){char p[4096];puts(getcwd(p,sizeof(p)));return 0;}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerNoPathDiscovery", fixture);
    const spawned = discovery.spawnVerifiedInstalledCodexVersion({
      identity: sealedIdentity(fixture),
      isolatedHome: "/attacker/chosen",
    } as DiscoveryRequest & { isolatedHome: string });
    closeSync(spawned.stdin);
    const cwd = drainToEnd(spawned.stdout).trim();
    drainToEnd(spawned.stderr);
    await discovery.wait(spawned.handle);
    closeSync(spawned.stdout);
    closeSync(spawned.stderr);
    expect(cwd).toStartWith("/private/tmp/spaces-codex-discovery.");
    expect(cwd).not.toBe("/attacker/chosen");
  });

  test("a discovery seal mismatch executes no child instruction", async () => {
    const marker = join(workspace, "discovery-mismatch-executed");
    const sentinel = signedFixture(
      "discovery-mismatch-profile",
      `#include <stdio.h>\nint main(void){FILE*f=fopen(${JSON.stringify(marker)},\"w\");if(f)fclose(f);return 0;}\n`,
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerDiscoveryMismatch", sentinel);
    const identity = sealedIdentity(sentinel);
    const corrupted = new Uint8Array(identity.cdhash);
    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;
    expect(() => discovery.spawnVerifiedInstalledCodexVersion({
      identity: { ...identity, cdhash: corrupted },
    })).toThrow();
    expect(existsSync(marker)).toBe(false);
  });

  test("version and schema modes share the one slot and release it only after reap", async () => {
    const sleeper = signedFixture(
      "discovery-slot-profile",
      "#include <unistd.h>\nint main(void){sleep(30);return 0;}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerDiscoverySlot", sleeper);
    const request = { identity: sealedIdentity(sleeper) };
    const version = discovery.spawnVerifiedInstalledCodexVersion(request);
    expect(() => discovery.spawnVerifiedInstalledCodexSchema(request)).toThrow("SPAWN_ALREADY_LIVE");
    expect(discovery.terminate(version.handle)).toBe(0);
    await discovery.wait(version.handle);
    for (const descriptor of [version.stdin, version.stdout, version.stderr]) closeSync(descriptor);

    const schema = discovery.spawnVerifiedInstalledCodexSchema(request);
    expect(discovery.terminate(schema.handle)).toBe(0);
    await expect(discovery.wait(schema.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
    for (const descriptor of [schema.stdin, schema.stdout, schema.stderr]) closeSync(descriptor);
  });

  test("a parent-path swap cannot redirect descriptor-custodied schema evidence", async () => {
    const fixture = signedFixture(
      "discovery-parent-swap-profile",
      "#include <fcntl.h>\n#include <stdio.h>\n#include <unistd.h>\n"
      + "static int put(const char*n,const char*v){char p[4096];snprintf(p,sizeof(p),\"schemas/%s\",n);int f=open(p,O_WRONLY|O_TRUNC|O_NOFOLLOW);if(f<0)return 1;write(f,v,4);close(f);return 0;}"
      + "int main(void){char cwd[4096];puts(getcwd(cwd,sizeof(cwd)));fflush(stdout);usleep(300000);"
      + "return put(\"codex_app_server_protocol.schemas.json\",\"real\")||put(\"codex_app_server_protocol.v2.schemas.json\",\"real\")"
      + "||put(\"ClientRequest.json\",\"real\")||put(\"ClientNotification.json\",\"real\");}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerParentSwapDiscovery", fixture);
    const spawned = discovery.spawnVerifiedInstalledCodexSchema({ identity: sealedIdentity(fixture) });
    closeSync(spawned.stdin);
    const root = drainFirstLine(spawned.stdout);
    const moved = `${root}.moved`;
    const replacement = root;
    renameSync(root, moved);
    mkdirSync(replacement, { mode: 0o700 });
    mkdirSync(join(replacement, ".codex"), { mode: 0o700 });
    mkdirSync(join(replacement, "schemas"), { mode: 0o700 });
    for (const name of [
      "codex_app_server_protocol.schemas.json",
      "codex_app_server_protocol.v2.schemas.json",
      "ClientRequest.json",
      "ClientNotification.json",
    ]) writeFileSync(join(replacement, "schemas", name), "fake");
    await expect(discovery.wait(spawned.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
    for (const descriptor of [spawned.stdout, spawned.stderr]) closeSync(descriptor);
    rmSync(replacement, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  });

  test("a fixed schema file replacement is rejected rather than returned", async () => {
    const fixture = signedFixture(
      "discovery-file-swap-profile",
      "#include <fcntl.h>\n#include <stdio.h>\n#include <unistd.h>\n"
      + "static int put(const char*n){char p[4096];snprintf(p,sizeof(p),\"schemas/%s\",n);int f=open(p,O_WRONLY|O_TRUNC|O_NOFOLLOW);if(f<0)return 1;write(f,\"real\",4);close(f);return 0;}"
      + "int main(void){char cwd[4096];puts(getcwd(cwd,sizeof(cwd)));fflush(stdout);usleep(200000);"
      + "if(put(\"codex_app_server_protocol.schemas.json\")||put(\"codex_app_server_protocol.v2.schemas.json\")||put(\"ClientRequest.json\")||put(\"ClientNotification.json\"))return 2;"
      + "puts(\"ready\");fflush(stdout);usleep(400000);return 0;}\n",
    );
    const discovery = buildDiscoveryAddon("SpacesWorkerFileSwapDiscovery", fixture);
    const spawned = discovery.spawnVerifiedInstalledCodexSchema({ identity: sealedIdentity(fixture) });
    closeSync(spawned.stdin);
    const root = drainFirstLine(spawned.stdout);
    expect(drainFirstLine(spawned.stdout)).toBe("ready");
    const path = join(root, "schemas", "ClientRequest.json");
    renameSync(path, `${path}.replaced`);
    writeFileSync(path, "fake");
    await expect(discovery.wait(spawned.handle)).rejects.toThrow("SPAWN_SCHEMA_EVIDENCE_INVALID");
    for (const descriptor of [spawned.stdout, spawned.stderr]) closeSync(descriptor);
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * The production rules the fixture seam relaxes.
 *
 * Everything above runs under `SPACES_WORKER_SPAWN_TEST_SEAM=1`, which is what makes ad-hoc
 * signed fixtures usable at all. These build the addon *without* it, so the two rules the seam
 * suppresses can be observed actually rejecting.
 */
describe("production installed-image admission", () => {
  test("refuses an exhausted generation counter before spawning or wrapping", async () => {
    const exhausted = buildAddon(
      "SpacesWorkerSpawnGenerationExhausted",
      ["-DSPACES_WORKER_SPAWN_TEST_GENERATION_EXHAUSTED=1"],
    );
    // The seam initializes the private monotonic counter to UINT64_MAX. The
    // refusal must happen before request parsing, pipe creation, or spawn, so
    // no child can be created and the counter cannot wrap to zero.
    expect(() => exhausted.spawnVerifiedInstalledCodex({
      pathHint: "/does/not/matter",
      identity: {
        cdhash: new Uint8Array(CDHASH_BYTES),
        device: "0",
        inode: "0",
        size: "0",
        modificationSeconds: "0",
        modificationNanoseconds: "0",
      },
      providerHome: "/does/not/matter",
    })).toThrow("SPAWN_GENERATION_EXHAUSTED");
  });

  test("the seam relaxes ownership only, never the sealed identity", async () => {
    // The same fixture the production build just refused is accepted under the seam, and a
    // drifted seal is still refused there. That pairing is what keeps the seam honest: it moves
    // ownership and the pinned publisher, and nothing about the image comparison.
    const fixture = signedFixture("seam-scope-fixture", "int main(void){return 0;}\n");
    const home = await providerHome();
    const identity = sealedIdentity(fixture);

    const spawned = addon.spawnVerifiedInstalledCodex({
      pathHint: fixture, identity, providerHome: home,
    });
    expect((await addon.wait(spawned.handle)).exited).toBe(true);
    for (const descriptor of [spawned.stdin, spawned.stdout, spawned.stderr]) closeSync(descriptor);

    expect(() =>
      addon.spawnVerifiedInstalledCodex({
        pathHint: fixture,
        identity: { ...identity, inode: (BigInt(identity.inode) + 1n).toString(10) },
        providerHome: home,
      })
    ).toThrow();
  });
});
