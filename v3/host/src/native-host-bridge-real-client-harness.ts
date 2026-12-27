import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { encodeNativeHostBridgeFrame, encodeNativeHostBridgeHelloBody, NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus, decodeNativeHostBridgeFrame } from "./native-host-bridge-protocol.ts";
import { lockIdentity } from "./native-host-bridge-transport.ts";
import { hello, nonce } from "./native-host-bridge-test-support.ts";

export interface RealClientChildResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RealClientHarness {
  readonly root: string;
  readonly lockDescriptor: number;
  readonly main: Socket;
  readonly control: Socket;
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly done: Promise<RealClientChildResult>;
}

function listen(path: string): Promise<{ server: Server; peer: Promise<Socket> }> {
  const server = createServer();
  const peer = new Promise<Socket>((resolve) => server.once("connection", resolve));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({ server, peer }));
  });
}

const HARNESS_DEADLINE_MS = 4_000;

/** Rejects after the harness deadline so a hung child never waits on Bun's test timeout. */
export function withHarnessDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`harness-deadline-${label}`)), HARNESS_DEADLINE_MS);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

/** Resolves with the first complete frame on the socket; bytes after it are rejected as a violation. */
export function nextFrame(socket: Socket): Promise<ReturnType<typeof decodeNativeHostBridgeFrame>> {
  return withHarnessDeadline(new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (data: Buffer | string): void => {
      buffered = Buffer.concat([buffered, Buffer.from(data)]);
      if (buffered.byteLength < 4 || buffered.byteLength < 4 + buffered.readUInt32BE(0)) return;
      socket.off("data", onData);
      if (buffered.byteLength !== 4 + buffered.readUInt32BE(0)) { reject(new Error("trailing-bytes")); return; }
      try { resolve(decodeNativeHostBridgeFrame(new Uint8Array(buffered))); }
      catch (error) { reject(error); }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  }), "frame");
}

export async function createRealClientHarness(scenario: string): Promise<RealClientHarness> {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "spaceskit-real-client-"));
  const lockPath = join(root, "lock");
  const lockDescriptor = openSync(lockPath, "w", 0o600);
  const mainPath = join(root, "main.sock");
  const controlPath = join(root, "control.sock");
  const servers: Server[] = [];
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const [mainServer, controlServer] = await Promise.all([listen(mainPath), listen(controlPath)]);
    servers.push(mainServer.server, controlServer.server);
    // `process.execPath` is the pinned Bun whenever the suite itself runs under it.
    const spawned = Bun.spawn([
      process.execPath,
      join(import.meta.dir, "native-host-bridge-real-client-child.ts"),
      mainPath, controlPath, lockPath, Buffer.from(nonce).toString("hex"), scenario,
    ], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp" },
      stdout: "pipe", stderr: "pipe",
    });
    child = spawned;
    const childExit = spawned.exited.then((code) => {
      throw new Error(`child-exited-${code}`);
    });
    const main = await withHarnessDeadline(Promise.race([mainServer.peer, childExit]), "main-peer");
    const control = await withHarnessDeadline(Promise.race([controlServer.peer, childExit]), "control-peer");
    main.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.HELLO,
      launchNonce: nonce,
      requestId: 0n,
      operation: NativeHostBridgeOperation.NONE,
      status: NativeHostBridgeStatus.OK,
      body: encodeNativeHostBridgeHelloBody({
        ...hello,
        lockIdentity: lockIdentity(lockDescriptor),
        parentProcessId: process.pid,
        childProcessId: spawned.pid,
      }),
    })));
    const ack = await Promise.race([nextFrame(main), childExit]);
    if (ack.kind !== NativeHostBridgeKind.HELLO_ACK) throw new Error("missing-hello-ack");
    const done = (async (): Promise<RealClientChildResult> => ({
      exitCode: await spawned.exited,
      stdout: await new Response(spawned.stdout).text(),
      stderr: await new Response(spawned.stderr).text(),
    }))();
    return { root, lockDescriptor, main, control, child: spawned, done };
  } catch (error) {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    try { closeSync(lockDescriptor); } catch {}
    rmSync(root, { recursive: true, force: true });
    throw error;
  } finally {
    for (const server of servers) server.close();
  }
}

/**
 * Kills a still-running child, waits for its exit under the harness deadline, and removes every
 * fixture. Never awaits an unbounded `done`, so a hung child cannot leak the temporary tree.
 */
export async function finishRealClientHarness(harness: RealClientHarness): Promise<void> {
  if (harness.child.exitCode === null) harness.child.kill("SIGKILL");
  try { await withHarnessDeadline(harness.child.exited, "exit"); } catch {}
  harness.done.catch(() => undefined);
  removeRealClientHarness(harness);
}

export function removeRealClientHarness(harness: RealClientHarness): void {
  harness.main.destroy();
  harness.control.destroy();
  try { closeSync(harness.lockDescriptor); } catch {}
  rmSync(harness.root, { recursive: true, force: true });
}
