import { expect, test } from "bun:test";
import type { InstalledClaudeCodeSealedIdentity } from "./installed-claude-code-seal.ts";
import type { ClaudeCodeLoginSpawnAddon } from "./verified-claude-code-login.ts";
import { spawnClaudeCodeLogin } from "./verified-claude-code-login.ts";

const identity: InstalledClaudeCodeSealedIdentity = {
  cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n,
  modificationSeconds: 4n, modificationNanoseconds: 5n,
};
const empty = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });

function fixture(browser: Uint8Array | Promise<Uint8Array> = new TextEncoder().encode(
  "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
)) {
  const handle = {};
  const events: string[] = [];
  const addon: ClaudeCodeLoginSpawnAddon = {
    spawnVerifiedInstalledClaudeCodeLogin(request) {
      expect(request.pathHint).toBe("/opt/homebrew/Caskroom/claude-code/2.1.236/claude");
      return { handle, stdin: 10, stdout: 11, stderr: 12 };
    },
    takeClaudeCodeBrowserRequest(received) {
      expect(received).toBe(handle); events.push("take");
      return Promise.resolve(browser);
    },
    interrupt() { events.push("interrupt"); return 0; },
    terminate(received) { expect(received).toBe(handle); events.push("terminate"); return 0; },
    wait(received) { expect(received).toBe(handle); events.push("wait"); return { exited: true, code: 0, signal: 0 }; },
  };
  const options = {
    identity, providerHome: "/provider", addon,
    closeDescriptor: () => { events.push("close"); },
    adaptStreams: () => ({
      stdin: { write() {}, flush() {}, end() {} }, stdout: empty(), stderr: empty(),
    }),
  };
  return { options, events };
}

test("requests the browser URL through the exact spawned handle and validates it unchanged", async () => {
  const f = fixture();
  const child = await spawnClaudeCodeLogin(f.options);
  expect(await child.authorizationUrl).toBe(
    "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback",
  );
  await child.dispose();
  expect(f.events).toEqual(["take", "close", "close", "close", "wait"]);
});

test("refuses malformed browser bytes and cleans up a synchronous take failure", async () => {
  const malformed = fixture(Uint8Array.from([0xc3, 0x28]));
  const child = await spawnClaudeCodeLogin(malformed.options);
  await expect(child.authorizationUrl).rejects.toThrow("CLAUDE_LOGIN_BROWSER_REQUEST_INVALID");

  const throwing = fixture();
  throwing.options.addon.takeClaudeCodeBrowserRequest = () => { throw new Error("take failed"); };
  await expect(spawnClaudeCodeLogin(throwing.options)).rejects.toThrow("CLAUDE_LOGIN_BROWSER_REQUEST_UNAVAILABLE");
  expect(throwing.events).toEqual(["terminate", "close", "close", "close", "wait"]);
});

test("keeps async URL failure observable without an unhandled rejection", async () => {
  const f = fixture(Promise.reject(new Error("native failure")));
  const child = await spawnClaudeCodeLogin(f.options);
  await expect(child.authorizationUrl).rejects.toThrow("CLAUDE_LOGIN_BROWSER_REQUEST_UNAVAILABLE");
});

test("reports uncertain cleanup when synchronous setup cleanup cannot terminate the child", async () => {
  const f = fixture();
  f.options.addon.takeClaudeCodeBrowserRequest = () => { throw new Error("take failed"); };
  f.options.addon.terminate = () => { throw new Error("terminate failed"); };
  await expect(spawnClaudeCodeLogin(f.options)).rejects.toThrow("CLAUDE_LOGIN_SETUP_CLEANUP_UNCERTAIN");
  expect(f.events).toEqual(["close", "close", "close", "wait"]);
});

test("reaps and closes the exact child when stream adaptation throws during construction", async () => {
  const f = fixture();
  f.options.adaptStreams = () => { throw new Error("adapter failed"); };
  await expect(spawnClaudeCodeLogin(f.options)).rejects.toThrow("adapter failed");
  expect(f.events).toEqual(["terminate", "wait", "close", "close", "close"]);
});
