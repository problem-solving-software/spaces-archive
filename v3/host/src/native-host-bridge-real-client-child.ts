import { dlopen, ptr } from "bun:ffi";
import { openSync } from "node:fs";

import { NATIVE_HOST_BRIDGE_FD, NATIVE_HOST_CONTROL_FD, NATIVE_HOST_LOCK_FD } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";

const LIBC = dlopen("/usr/lib/libSystem.B.dylib", {
  socket: { args: ["int", "int", "int"], returns: "int" },
  connect: { args: ["int", "pointer", "int"], returns: "int" },
  dup2: { args: ["int", "int"], returns: "int" },
  close: { args: ["int"], returns: "int" },
  fcntl: { args: ["int", "int", "int"], returns: "int" },
  setsockopt: { args: ["int", "int", "int", "pointer", "u32"], returns: "int" },
  poll: { args: ["pointer", "u32", "int"], returns: "int" },
}) as unknown as { readonly symbols: {
  readonly socket: (domain: number, type: number, protocol: number) => number;
  readonly connect: (descriptor: number, address: ReturnType<typeof ptr>, length: number) => number;
  readonly dup2: (descriptor: number, target: number) => number;
  readonly close: (descriptor: number) => number;
  readonly fcntl: (descriptor: number, command: number, argument: number) => number;
  readonly setsockopt: (descriptor: number, level: number, option: number, value: ReturnType<typeof ptr>, length: number) => number;
  readonly poll: (state: ReturnType<typeof ptr>, count: number, timeout: number) => number;
} };

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const SOL_SOCKET = 0xffff;
const SO_RCVTIMEO = 0x1006;
const SO_SNDTIMEO = 0x1005;
const EBADF = 9;
const EINVAL = 22;
const POLLIN = 0x0001;
const POLLERR = 0x0008;
const POLLHUP = 0x0010;
const POLLNVAL = 0x0020;

// The real transport loads the bundled descriptor addon beside the executable. This
// standalone fixture has no signed bundle, so it supplies the addon's two hooks with the
// SAME libSystem calls and the SAME descriptor allowlists as host/native/native-host-fd.c,
// keeping the transport and client code unchanged and every production check live.
const originalDlopen = process.dlopen;
process.dlopen = ((module: { exports: unknown }, path: string) => {
  if (String(path).endsWith("SpacesHostFD.node")) {
    module.exports = {
      setCloseOnExec: (descriptor: number): number => {
        if (![NATIVE_HOST_BRIDGE_FD, NATIVE_HOST_LOCK_FD, NATIVE_HOST_CONTROL_FD].includes(descriptor)) return EINVAL;
        return LIBC.symbols.fcntl(descriptor, F_SETFD, FD_CLOEXEC) === 0 ? 0 : EBADF;
      },
      clearSocketTimeouts: (descriptor: number): number => {
        if (![NATIVE_HOST_BRIDGE_FD, NATIVE_HOST_CONTROL_FD].includes(descriptor)) return EINVAL;
        const timeout = new Uint8Array(16);
        return LIBC.symbols.setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, ptr(timeout), 16) === 0 &&
          LIBC.symbols.setsockopt(descriptor, SOL_SOCKET, SO_SNDTIMEO, ptr(timeout), 16) === 0 ? 0 : EINVAL;
      },
      pollDescriptor: (descriptor: number): number => {
        if (![NATIVE_HOST_BRIDGE_FD, NATIVE_HOST_CONTROL_FD].includes(descriptor)) return 2;
        const state = new Uint8Array(8);
        const view = new DataView(state.buffer);
        view.setInt32(0, descriptor, true); view.setInt16(4, POLLIN, true);
        const result = LIBC.symbols.poll(ptr(state), 1, 0);
        if (result === 0) return 0;
        if (result < 0) return 2;
        const revents = view.getInt16(6, true);
        if (revents & POLLHUP) return 1;
        if (revents & (POLLERR | POLLNVAL)) return 2;
        return 0;
      },
    };
    return;
  }
  originalDlopen(module, path);
}) as typeof process.dlopen;

const [mainPath, controlPath, lockPath, launchNonce, scenario] = process.argv.slice(2);

function connectUnix(path: string): number {
  const descriptor = LIBC.symbols.socket(AF_UNIX, SOCK_STREAM, 0);
  if (descriptor < 0) throw new Error("socket");
  const encodedPath = new TextEncoder().encode(path);
  if (encodedPath.byteLength > 103) throw new Error("socket-path");
  const address = new Uint8Array(106);
  address[0] = 2 + encodedPath.byteLength + 1;
  address[1] = AF_UNIX;
  address.set(encodedPath, 2);
  if (LIBC.symbols.connect(descriptor, ptr(address), address[0]) !== 0) {
    LIBC.symbols.close(descriptor);
    throw new Error("connect");
  }
  return descriptor;
}

function move(descriptor: number, target: number): void {
  if (descriptor !== target && LIBC.symbols.dup2(descriptor, target) < 0) throw new Error("dup2");
  if (descriptor !== target) LIBC.symbols.close(descriptor);
}

async function run(): Promise<void> {
  if (launchNonce === undefined) throw new Error("arguments");
  const main = connectUnix(mainPath!);
  const control = connectUnix(controlPath!);
  const lock = openSync(lockPath!, "r");
  // Bun may allocate these new descriptors in the 3–5 range. Stage first so moving
  // one capability cannot close another source descriptor.
  move(control, 100);
  move(lock, 101);
  move(main, 102);
  move(102, NATIVE_HOST_BRIDGE_FD);
  move(101, NATIVE_HOST_LOCK_FD);
  move(100, NATIVE_HOST_CONTROL_FD);
  const { NativeHostBridgeClient } = await import("./native-host-bridge-client.ts");
  const { NativeHostIntelligenceBridge } = await import("./native-host-intelligence-bridge.ts");
  const client = NativeHostBridgeClient.connect();
  if (scenario === "main-request-with-parent-watcher") {
    const readyGate = client.controlRequest(NativeHostBridgeOperation.INTELLIGENCE_PROMPT, Uint8Array.of(9));
    await readyGate;
    client.sendReady();
    await Bun.sleep(100);
    const parentClosure = client.waitForParentClosureAsync();
    const hostUid = new TextEncoder().encode("host_0192f1d0000070008000000000000001");
    const body = client.request(NativeHostBridgeOperation.HOST_NOISE_STATIC_KEY,
      Uint8Array.from([0, 0, hostUid.byteLength, ...hostUid]));
    await parentClosure;
    console.log(JSON.stringify({ bodyLength: body.byteLength, parentClosed: true }));
    return;
  }
  if (scenario === "parent-already-closed") {
    client.sendReady();
    await Bun.sleep(100);
    try {
      await client.waitForParentClosureAsync();
      console.log(JSON.stringify({ parentClosed: true }));
    } catch (error) {
      console.log(JSON.stringify({ parentClosedError: error instanceof Error ? error.message : String(error) }));
    }
    return;
  }
  if (scenario === "sequential-control") {
    const { NativeHostBridgeOperation } = await import("./native-host-bridge-protocol.ts");
    const secondBodyPromise = client.controlRequest(NativeHostBridgeOperation.INTELLIGENCE_PROMPT, Uint8Array.of(1))
      .then(() => client.controlRequest(NativeHostBridgeOperation.INTELLIGENCE_PROMPT, Uint8Array.of(2)));
    const secondBody = await secondBodyPromise;
    console.log(JSON.stringify([secondBody.byteLength]));
    client.close();
    return;
  }
  if (scenario === "claude-probe-admission") {
    const { encodeClaudeCodeAccountProbeRequestBody } = await import("./native-host-bridge-claude-code-enrollment-protocol.ts");
    const { encodeNativeHostWorkerStartBody } = await import("./native-host-bridge-protocol.ts");
    const request = encodeClaudeCodeAccountProbeRequestBody({ generation: 29n, sealSha256: new Uint8Array(32).fill(7) });
    const probe = client.requestAsync(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT, request);
    let startRejected = false;
    try { client.request(NativeHostBridgeOperation.WORKER_START, encodeNativeHostWorkerStartBody(30n, Uint8Array.of(1))); }
    catch (error) { startRejected = error instanceof Error && "kind" in error && (error as { kind: string }).kind === "unavailable"; }
    const availability = client.controlRequest(NativeHostBridgeOperation.INTELLIGENCE_AVAILABILITY, Uint8Array.of(1));
    const controlBody = await availability;
    const probeBody = await probe;
    const nextRequest = client.request(NativeHostBridgeOperation.WORKER_START, encodeNativeHostWorkerStartBody(30n, Uint8Array.of(1)));
    const finish = client.controlRequest(NativeHostBridgeOperation.WORKER_FINISH, Uint8Array.of(1));
    const finishBody = await finish;
    console.log(JSON.stringify({ startRejected, controlLength: controlBody.byteLength, probeLength: probeBody.byteLength,
      nextLength: nextRequest.byteLength, finishLength: finishBody.byteLength, custodyReleased: !client.hasWorkerGenerationCustody }));
    client.close();
    return;
  }
  const prompt = scenario === "oversized-request"
    ? "x".repeat(65_537)
    : "hi";
  const result = await new NativeHostIntelligenceBridge(client).prompt({
    turnUid: "trn_0192f1d0-0000-7000-8000-000000000001",
    modelRef: "model",
    prompt,
  });
  if (scenario === "sequential-control") {
    const second = await new NativeHostIntelligenceBridge(client).prompt({
      turnUid: "trn_0192f1d0-0000-7000-8000-000000000002",
      modelRef: "model",
      prompt: "second",
    });
    console.log(JSON.stringify([result, second], (_, value) => typeof value === "bigint" ? Number(value) : value));
  } else {
    console.log(JSON.stringify(result, (_, value) => typeof value === "bigint" ? Number(value) : value));
  }
  client.close();
}

try {
  await run();
  process.exit(0);
} catch (error) {
  const code = error && typeof error === "object" && "kind" in error
    ? String((error as { kind: unknown }).kind)
    : "child-failure";
  console.log(JSON.stringify({ error: code }));
  process.exit(1);
}
