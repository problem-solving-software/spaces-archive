import { describe, expect, test } from "bun:test";
import {
  spawnVerifiedInstalledClaudeCode,
  VerifiedClaudeCodeSpawnError,
  type VerifiedClaudeCodeSpawnAddon,
} from "./verified-claude-code-spawn.ts";
import { INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX } from "./installed-claude-code-seal.ts";
import { launchClaudeCodeChild } from "./claude-code-launch.ts";
import { AgentProviderSessionPersistence } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

const identity = {
  cdhash: Uint8Array.from(Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex")),
  device: 11n,
  inode: 12n,
  size: 13n,
  modificationSeconds: 14n,
  modificationNanoseconds: 15n,
};
const empty = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });

describe("verified Claude Code spawn", () => {
  test("persistent launch requires the verified path before spawning", async () => {
    await expect(launchClaudeCodeChild({
      executablePath: "/claude", providerHome: "/provider", workspace: "/workspace",
      environment: {}, modelRef: "model",
    }, ["/claude"], AgentProviderSessionPersistence.PERSISTENT))
      .rejects.toMatchObject({ code: "HARNESS_VERIFIED_SPAWN_REQUIRED" });
  });

  test("persistent interruption sends SIGINT semantics before waiting on the verified child", async () => {
    const events: string[] = [];
    let request: unknown;
    const addon: VerifiedClaudeCodeSpawnAddon = {
      spawnVerifiedInstalledClaudeCode(value) {
        request = value;
        return { handle: {}, stdin: 10, stdout: 11, stderr: 12 };
      },
      interrupt: () => (events.push("interrupt"), 0),
      terminate: () => (events.push("terminate"), 0),
      wait: async () => (events.push("wait"), { exited: true, code: 0, signal: 0 }),
    };
    const child = await launchClaudeCodeChild({
      executablePath: "/claude", providerHome: "/provider", workspace: "/workspace",
      environment: {}, modelRef: "model", resumeSessionRef: "session.1",
      verifiedSpawn: {
        sealedIdentity: identity, addon, closeDescriptor: () => undefined,
        adaptStreams: () => ({
          stdin: { write() {}, flush() {}, end() {} }, stdout: empty(), stderr: empty(),
        }),
      },
    }, ["/claude"], AgentProviderSessionPersistence.PERSISTENT);
    expect(request).toMatchObject({
      pathHint: "/claude", providerHome: "/provider", workspace: "/workspace",
      modelRef: "model", resumeSessionRef: "session.1",
    });
    await child.shutdown(10, true);
    expect(events).toEqual(["interrupt", "wait"]);
  });

  test("passes the supplied seal and exact request fields without measuring the image", async () => {
    let request: unknown;
    const events: string[] = [];
    const addon: VerifiedClaudeCodeSpawnAddon = {
      spawnVerifiedInstalledClaudeCode(value) {
        request = value;
        return { handle: {}, stdin: 10, stdout: 11, stderr: 12 };
      },
      interrupt: () => (events.push("interrupt"), 0),
      terminate: () => (events.push("terminate"), 0),
      wait: async () => (events.push("wait"), { exited: true, code: 0, signal: 0 }),
    };
    const child = spawnVerifiedInstalledClaudeCode({
      addon,
      executablePath: "/missing/claude",
      identity,
      providerHome: "/provider",
      workspace: "/workspace",
      modelRef: "claude-model",
      resumeSessionRef: "session.1",
      closeDescriptor: () => undefined,
      adaptStreams: () => ({ stdin: { write() {}, flush() {}, end() {} }, stdout: empty(), stderr: empty() }),
    });
    expect(request).toEqual({
      pathHint: "/missing/claude",
      identity: {
        cdhash: identity.cdhash,
        device: "11", inode: "12", size: "13",
        modificationSeconds: "14", modificationNanoseconds: "15",
      },
      providerHome: "/provider",
      workspace: "/workspace",
      modelRef: "claude-model",
      resumeSessionRef: "session.1",
    });
    child.interrupt();
    child.terminate();
    await child.dispose();
    expect(events).toEqual(["interrupt", "terminate", "wait"]);
  });

  test("terminates and waits when a result with a handle is malformed", () => {
    const events: string[] = [];
    const addon: VerifiedClaudeCodeSpawnAddon = {
      spawnVerifiedInstalledClaudeCode: () => ({ handle: {}, stdin: 1, stdout: 1, stderr: 2 }),
      interrupt: () => 0,
      terminate: () => (events.push("terminate"), 0),
      wait: () => (events.push("wait"), { exited: true, code: 0, signal: 0 }),
    };
    expect(() => spawnVerifiedInstalledClaudeCode({
      addon, executablePath: "/claude", identity, providerHome: "/provider",
      workspace: "/workspace", modelRef: "model",
    })).toThrow(VerifiedClaudeCodeSpawnError);
    expect(events).toEqual(["terminate", "wait"]);
  });

  test("rejects invalid stream bounds before the addon spawns anything", () => {
    let spawned = 0;
    const addon: VerifiedClaudeCodeSpawnAddon = {
      spawnVerifiedInstalledClaudeCode() { spawned += 1; return { handle: {}, stdin: 10, stdout: 11, stderr: 12 }; },
      interrupt: () => 0,
      terminate: () => 0,
      wait: () => ({ exited: true, code: 0, signal: 0 }),
    };
    expect(() => spawnVerifiedInstalledClaudeCode({
      addon, executablePath: "/missing/claude", identity, providerHome: "/provider", workspace: "/workspace",
      modelRef: "claude-model", maximumStdoutBytes: 0, closeDescriptor: () => undefined,
      adaptStreams: () => ({ stdin: { write: () => undefined, flush: () => undefined, end: () => undefined }, stdout: empty(), stderr: empty() }),
    })).toThrow(VerifiedClaudeCodeSpawnError);
    expect(spawned).toBe(0);
  });

  test("reads the native handle exactly once so cleanup targets the validated child", () => {
    const handles: object[] = [];
    const seen: object[] = [];
    const result = {
      get handle(): object { const next = { id: handles.length }; handles.push(next); return next; },
      stdin: 10, stdout: 10, stderr: 12,
    };
    const addon: VerifiedClaudeCodeSpawnAddon = {
      spawnVerifiedInstalledClaudeCode: () => result,
      interrupt: () => 0,
      terminate: (handle) => (seen.push(handle), 0),
      wait: (handle) => (seen.push(handle), { exited: true, code: 0, signal: 0 }),
    };
    expect(() => spawnVerifiedInstalledClaudeCode({
      addon, executablePath: "/missing/claude", identity, providerHome: "/provider", workspace: "/workspace",
      modelRef: "claude-model", closeDescriptor: () => undefined,
      adaptStreams: () => ({ stdin: { write: () => undefined, flush: () => undefined, end: () => undefined }, stdout: empty(), stderr: empty() }),
    })).toThrow(VerifiedClaudeCodeSpawnError);
    const first = handles[0];
    expect(handles.length).toBe(1);
    if (first === undefined) throw new Error("handle was never read");
    expect(seen).toEqual([first, first]);
  });
});
