import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
const CURRENT_VERSION = `${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version}\n`;

const mode = process.argv[2] ?? "complete";
const args = process.argv.slice(3);


/**
 * The marker every leak-detecting descendant carries on its own command line.
 *
 * The bound must be observable from outside this process tree, so the marker
 * lives in `argv` — where `ps` can actually see it — rather than in an
 * environment variable, which `ps -o command=` never prints.
 */
const DESCENDANT_MARKER = "spaces-codex-discovery-descendant";

/**
 * Spawns one descendant that inherits this process's stdout/stderr pipes and
 * outlives it, staying inside the command's own process group.
 *
 * This is the shape that defeats a direct-child-only reap: the adapter waits on
 * the pipes, the descendant holds their write ends open, and the pipes never
 * reach EOF even after the direct child is gone. The descendant is deliberately
 * *not* `detached` — it stays in the group the adapter created, which is
 * precisely the population a correct group kill must clear. A descendant that
 * created its own group would model a process escaping the group entirely,
 * which no process-group reap can or should be expected to reach.
 */
function spawnPipeHoldingDescendant(): void {
  spawn(
    "/bin/sh",
    ["-c", `exec -a ${DESCENDANT_MARKER} sleep 30`],
    { detached: false, stdio: ["ignore", "inherit", "inherit"] },
  ).unref();
}

/**
 * This process's own process group, read from the kernel.
 *
 * The pinned Bun exposes no `getpgid`, and the parent cannot answer this
 * question on the child's behalf — which group the child *landed* in is
 * precisely what the shared/isolated distinction is about.
 */
function ownProcessGroup(): number {
  const result = Bun.spawnSync(
    ["/bin/ps", "-o", "pgid=", "-p", String(process.pid)],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) return -1;
  return Number(new TextDecoder().decode(result.stdout).trim());
}

if (args[0] === "--version") {
  if (mode === "version-hang") await new Promise(() => undefined);
  if (mode === "version-report-pgid") {
    // Reports the process group this command was actually placed in.
    //
    // Group membership is the whole subject of the shared/isolated modes, and
    // it cannot be observed from the parent: `detached` is an argument the
    // parent passes, not evidence about the child. Only the child can say
    // which group it landed in, so it prints its own `getpgid(0)` and the test
    // compares that against the group the test process itself leads.
    // Written synchronously and followed by an immediate exit so the bytes are
    // in the pipe before the direct child is gone; the generic version writer
    // below must never also run for this mode.
    // `ps` rather than `process.getpgid`, which the pinned Bun does not
    // provide. The value must come from the kernel's view of this process, so
    // asking the OS is the portable answer and not a workaround.
    writeSync(1, `pgid ${ownProcessGroup()}\n`);
    process.exit(0);
  }
  if (mode === "version-shared-straggler") {
    // Leaves a marked straggler in whatever group this command belongs to and
    // then hangs. In shared mode the bounded runner deliberately does *not*
    // signal the group, so this process survives the command; only the outer
    // group owner — in production the native probe — can clear it.
    spawnPipeHoldingDescendant();
    await new Promise(() => undefined);
  }
  if (mode === "version-orphan-descendant") {
    // Leaves the pipe-holding descendant behind and exits promptly: the direct
    // child is reaped by any implementation, so only a group kill clears this.
    spawnPipeHoldingDescendant();
    process.stdout.write(CURRENT_VERSION);
    process.exit(0);
  }
  if (mode === "version-hang-descendant") {
    // Both the direct child and its descendant outlive the bound.
    spawnPipeHoldingDescendant();
    await new Promise(() => undefined);
  }
  if (mode.startsWith("version-slow:")) {
    // Consumes most of a shared bound without failing, so a second command
    // that resets its budget is observably distinguishable from one that
    // inherits only the remaining time. The delay rides on argv because the
    // adapter's environment allowlist correctly refuses any extra key.
    await Bun.sleep(Number(mode.slice("version-slow:".length)));
    process.stdout.write(CURRENT_VERSION);
    process.exit(0);
  }
  if (mode === "version-late-flood") {
    // Write synchronously so the bytes are guaranteed to be in the inherited
    // pipe before the direct child exits. Node may deliver the pipe data only
    // after its `exit` event; the bounded runner must drain before checking
    // its output budget or this overflow is missed.
    writeSync(1, Buffer.alloc(4_096, 0x78));
    process.exit(0);
  }
  if (mode === "version-late-descendant-flood") {
    // The direct child exits before this inherited-pipe writer emits its
    // bytes. The bounded drain must account for them before checking stdout.
    spawn(
      "/bin/sh",
      ["-c", "sleep 0.05; dd if=/dev/zero bs=4096 count=1 2>/dev/null | tr '\\0' x"],
      { detached: false, stdio: ["ignore", "inherit", "inherit"] },
    ).unref();
    process.exit(0);
  }
  if (mode === "version-flood-hang") {
    // Leave the bytes buffered while the direct child remains alive. This
    // exercises output-limit selection when the body also times out.
    writeSync(1, Buffer.alloc(4_096, 0x78));
    await new Promise(() => undefined);
  }
  if (mode === "version-flood") process.stdout.write("x".repeat(1_024));
  else {
    process.stdout.write(
      mode === "bad-version" ? "not-codex\n"
      : mode === "old-version" ? "codex-cli 0.147.0-alpha.6.5\n"
      : CURRENT_VERSION,
    );
  }
  process.exit(0);
}

const outIndex = args.indexOf("--out");
if (args[0] !== "app-server" || outIndex < 0 || args[outIndex + 1] === undefined) process.exit(2);
if (mode === "schema-hang") await new Promise(() => undefined);
if (mode === "schema-hang-descendant" || mode === "version-hang-descendant") {
  spawnPipeHoldingDescendant();
  await new Promise(() => undefined);
}
if (mode.startsWith("version-slow:")) {
  // The schema half of the shared-bound probe: it hangs, so the only question
  // the test asks is how much time this second command was actually granted.
  await new Promise(() => undefined);
}
const output = args[outIndex + 1]!;
await mkdir(output, { recursive: true });
if (mode === "schema-oversize") {
  await Bun.write(join(output, "codex_app_server_protocol.schemas.json"), `{"x":"${"x".repeat(4_096)}"}`);
  await Bun.write(join(output, "codex_app_server_protocol.v2.schemas.json"), "{}");
  await Bun.write(join(output, "ClientRequest.json"), requestSchema([]));
  await Bun.write(join(output, "ClientNotification.json"), requestSchema(["initialized"]));
  process.exit(0);
}

const requestMethods = [
  "initialize",
  "thread/start",
  "thread/resume",
  "thread/read",
  "turn/start",
  "turn/interrupt",
];
const missingRequest = new Map([
  ["missing-initialize", "initialize"],
  ["missing-thread-start", "thread/start"],
  ["missing-thread-resume", "thread/resume"],
  ["missing-thread-read", "thread/read"],
  ["missing-turn-start", "turn/start"],
  ["missing-turn-interrupt", "turn/interrupt"],
]);
const removed = mode === "unreachable-turn" ? "turn/start" : missingRequest.get(mode);
if (removed !== undefined) requestMethods.splice(requestMethods.indexOf(removed), 1);
const request = requestSchema(requestMethods, mode === "unreachable-turn" ? "turn/start" : undefined);
await Bun.write(join(output, "codex_app_server_protocol.schemas.json"), "{}");
await Bun.write(join(output, "codex_app_server_protocol.v2.schemas.json"), "{}");
await Bun.write(
  join(output, "ClientRequest.json"),
  mode === "duplicate-schema" ? `{"oneOf":[],"oneOf":[]}` : request,
);
await Bun.write(
  join(output, "ClientNotification.json"),
  requestSchema(mode === "missing-initialized" ? [] : ["initialized"]),
);

function requestSchema(methods: readonly string[], unreachable?: string): string {
  return JSON.stringify({
    oneOf: methods.map((method) => ({
      type: "object",
      properties: { method: { title: "FixtureMethod", enum: [method] } },
    })),
    ...(unreachable === undefined
      ? {}
      : { definitions: { stale: { title: "StaleMethod", enum: [unreachable] } } }),
  });
}
