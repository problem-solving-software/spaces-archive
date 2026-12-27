import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonRpcLine } from "../codex-app-server-protocol.ts";

export async function observerFixture(
  script: (message: Record<string, unknown>, send: (value: unknown) => void) => void,
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "codex-observer-")));
  const path = join(directory, "rpc.sock");
  const messages: Record<string, unknown>[] = [];
  const sockets = new Set<Bun.Socket<{ pending: string; outgoing: Buffer }>>();
  let closeCount = 0;
  function flush(socket: Bun.Socket<{ pending: string; outgoing: Buffer }>) {
    if (socket.data.outgoing.length === 0) return;
    const written = socket.write(socket.data.outgoing);
    if (written < 0) { socket.terminate(); return; }
    socket.data.outgoing = Buffer.from(socket.data.outgoing.subarray(written));
  }
  function write(socket: Bun.Socket<{ pending: string; outgoing: Buffer }>, value: string) {
    socket.data.outgoing = Buffer.concat([socket.data.outgoing, Buffer.from(value)]);
    flush(socket);
  }
  const server = Bun.listen<{ pending: string; outgoing: Buffer }>({
    unix: path,
    socket: {
      open(socket) { socket.data = { pending: "", outgoing: Buffer.alloc(0) }; sockets.add(socket); },
      data(socket, bytes) {
        socket.data.pending += bytes.toString();
        for (;;) {
          const end = socket.data.pending.indexOf("\n");
          if (end < 0) break;
          const message = JSON.parse(socket.data.pending.slice(0, end)) as Record<string, unknown>;
          socket.data.pending = socket.data.pending.slice(end + 1);
          messages.push(message);
          script(message, value => write(socket, jsonRpcLine(value)));
        }
      },
      drain: flush,
      close(socket) { sockets.delete(socket); closeCount++; },
      error() {},
    },
  });
  return {
    directory, path, endpoint: `unix://${path}`, messages,
    get closeCount() { return closeCount; },
    send(value: unknown) { for (const socket of sockets) write(socket, jsonRpcLine(value)); },
    raw(value: string) { for (const socket of sockets) write(socket, value); },
    disconnect() { for (const socket of sockets) socket.terminate(); },
    async dispose() {
      for (const socket of sockets) socket.terminate();
      server.stop(true);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function fixtureThread(id = "thread-a", overrides: Record<string, unknown> = {}) {
  return {
    id, cliVersion: "0.153.4", createdAt: 1, updatedAt: 2, cwd: "/fixture",
    ephemeral: false, modelProvider: "openai", preview: "", projectId: null,
    sessionId: id, source: "cli", status: { type: "idle" }, turns: [], ...overrides,
  };
}

export async function eventually(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("fixture condition timed out");
}
