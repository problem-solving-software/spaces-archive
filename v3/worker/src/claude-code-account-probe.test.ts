import { expect, test } from "bun:test";
import { probeClaudeCodeAccount } from "./claude-code-account-probe.ts";
import { CLAUDE_CODE_EXECUTABLE_PATH } from "../../shared/ts/installed-claude-code-profile.ts";
import type { ClaudeCodeAccountProbeSpawnAddon } from "./verified-claude-code-account-probe.ts";

const identity = { cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n,
  modificationSeconds: 4n, modificationNanoseconds: 5n };
const absent = '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}';
const stream = (text: string) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
function fixture(stdout = absent) {
  const events: string[] = [];
  let request: unknown;
  let release!: (value: { exited: boolean; code: number; signal: number }) => void;
  const reaped = new Promise<{ exited: boolean; code: number; signal: number }>(resolve => { release = resolve; });
  const addon: ClaudeCodeAccountProbeSpawnAddon = {
    spawnVerifiedInstalledClaudeCodeAccountProbe(value) { request = value; events.push("spawn"); return { handle: {}, stdin: 10, stdout: 11, stderr: 12 }; },
    interrupt() { throw new Error("not used"); },
    terminate() { events.push("terminate"); release({ exited: false, code: 0, signal: 9 }); return 0; },
    wait() { events.push("wait"); return reaped; },
  };
  const options = { identity, providerHome: "/provider", addon,
    closeDescriptor: () => { events.push("close"); },
    adaptStreams: () => ({ stdin: { write() {}, flush() {}, end() {} }, stdout: stream(stdout), stderr: stream("") }) };
  return { options, events, request: () => request, release };
}

test("fixed launch fields and absent result withheld until positive reap", async () => {
  const f = fixture(); let returned = false;
  const task = probeClaudeCodeAccount(f.options).then(value => { returned = true; return value; });
  await Promise.resolve(); await Promise.resolve();
  expect(returned).toBe(false);
  expect(f.request()).toEqual({ pathHint: CLAUDE_CODE_EXECUTABLE_PATH, providerHome: "/provider",
    identity: { cdhash: identity.cdhash, device: "1", inode: "2", size: "3", modificationSeconds: "4", modificationNanoseconds: "5" } });
  f.release({ exited: true, code: 1, signal: 0 });
  expect(await task).toEqual({ accountPresent: false });
  expect(f.events).toEqual(["spawn", "wait", "close", "close", "close"]);
});

test("cancellation terminates and reaps the exact child before failure", async () => {
  const f = fixture(); const controller = new AbortController();
  const task = probeClaudeCodeAccount({ ...f.options, signal: controller.signal });
  controller.abort();
  await expect(task).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  expect(f.events).toContain("terminate"); expect(f.events.filter(e => e === "wait")).toHaveLength(1);
  expect(f.events.filter(e => e === "close")).toHaveLength(3);
});

test("oversized provider output fails with exact child cleanup", async () => {
  const f = fixture("x".repeat(16385));
  await expect(probeClaudeCodeAccount(f.options)).rejects.toThrow("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  expect(f.events).toContain("terminate"); expect(f.events.filter(e => e === "close")).toHaveLength(3);
});

test("pre-cancelled probe never spawns", async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  await expect(probeClaudeCodeAccount({ ...f.options, signal: controller.signal })).rejects.toThrow();
  expect(f.events).toEqual([]);
});

test("each purpose reaches exactly one native export, with identical launch fields", async () => {
  const reached: string[] = [];
  for (const purpose of ["managed", "local-user"] as const) {
    // One fixture per purpose: the wrapped addon must spawn, wait on and release the same child.
    const f = fixture();
    const addon = {
      ...f.options.addon,
      spawnVerifiedInstalledClaudeCodeAccountProbe(value: unknown) {
        reached.push("managed");
        return f.options.addon.spawnVerifiedInstalledClaudeCodeAccountProbe(value as never);
      },
      spawnVerifiedInstalledClaudeCodeLocalAccountProbe(value: unknown) {
        reached.push("local-user");
        return f.options.addon.spawnVerifiedInstalledClaudeCodeAccountProbe(value as never);
      },
    } as unknown as ClaudeCodeAccountProbeSpawnAddon;
    const task = probeClaudeCodeAccount({ ...f.options, addon, purpose });
    f.release({ exited: true, code: 1, signal: 0 });
    await task;
    // No caller argv, environment or account path: the request is the same three fields either
    // way. Which account is read is decided natively, by the export the purpose selected.
    expect(f.request()).toEqual({
      pathHint: CLAUDE_CODE_EXECUTABLE_PATH, providerHome: "/provider",
      identity: { cdhash: identity.cdhash, device: "1", inode: "2", size: "3",
        modificationSeconds: "4", modificationNanoseconds: "5" },
    });
  }
  expect(reached).toEqual(["managed", "local-user"]);
});

// Malformed-purpose refusal is covered in claude-code-account-probe-purpose-guard.test.ts.
test("a missing local export fails closed instead of falling back to the managed probe", async () => {
  const f = fixture();
  await expect(probeClaudeCodeAccount({ ...f.options, purpose: "local-user" }))
    .rejects.toThrow("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  expect(f.events).toEqual([]);
});
