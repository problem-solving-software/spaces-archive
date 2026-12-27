import { expect, test } from "bun:test";
import {
  encodeNativeHostBridgeFrame,
  NativeHostBridgeKind,
  NativeHostBridgeOperation,
  NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";
import {
  createRealClientHarness,
  finishRealClientHarness,
  nextFrame,
  withHarnessDeadline,
} from "./native-host-bridge-real-client-harness.ts";

test("control reader survives a sequential request issued by the prior response continuation", async () => {
  const harness = await createRealClientHarness("sequential-control");
  try {
    const first = await nextFrame(harness.control);
    expect(first.operation).toBe(NativeHostBridgeOperation.INTELLIGENCE_PROMPT);
    harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: first.launchNonce,
      requestId: first.requestId, operation: first.operation, status: NativeHostBridgeStatus.OK,
      body: Uint8Array.from([1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 111]),
    })));
    const second = await withHarnessDeadline(nextFrame(harness.control), "sequential-control");
    expect(second.operation).toBe(NativeHostBridgeOperation.INTELLIGENCE_PROMPT);
    expect(second.requestId).not.toBe(first.requestId);
    harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: second.launchNonce,
      requestId: second.requestId, operation: second.operation, status: NativeHostBridgeStatus.OK,
      body: Uint8Array.from([1, 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 2, 121, 101, 115]),
    })));
    const result = await withHarnessDeadline(harness.done, "sequential-control-done");
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toHaveLength(1);
  } finally {
    await finishRealClientHarness(harness);
  }
});

test("parent-closure watcher does not steal a post-READY main-lane response", async () => {
  const harness = await createRealClientHarness("main-request-with-parent-watcher");
  try {
    const readyPromise = nextFrame(harness.main);
    const readyGate = await nextFrame(harness.control);
    expect(readyGate.kind).toBe(NativeHostBridgeKind.REQUEST);
    harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: readyGate.launchNonce,
      requestId: readyGate.requestId,
      operation: readyGate.operation,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(),
    })));
    const ready = await withHarnessDeadline(Promise.race([
      readyPromise,
      harness.done.then((result) => { throw new Error(`child-before-ready-${result.exitCode}:${result.stdout}:${result.stderr}`); }),
    ]), "ready");
    expect(ready.kind).toBe(NativeHostBridgeKind.READY);
    const request = await withHarnessDeadline(nextFrame(harness.main), "main-request");
    expect(request.kind).toBe(NativeHostBridgeKind.REQUEST);
    expect(request.operation).toBe(NativeHostBridgeOperation.HOST_NOISE_STATIC_KEY);
    harness.main.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE,
      launchNonce: request.launchNonce,
      requestId: request.requestId,
      operation: request.operation,
      status: NativeHostBridgeStatus.OK,
      body: new Uint8Array(32),
    })));
    harness.main.destroy();
    const result = await withHarnessDeadline(harness.done, "main-request-with-parent-watcher");
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ bodyLength: 32, parentClosed: true });
  } finally {
    await finishRealClientHarness(harness);
  }
});

test("parent-closure watcher resolves when the parent is already closed at first poll", async () => {
  const harness = await createRealClientHarness("parent-already-closed");
  try {
    const ready = await nextFrame(harness.main);
    expect(ready.kind).toBe(NativeHostBridgeKind.READY);
    harness.main.destroy();
    const result = await withHarnessDeadline(harness.done, "parent-already-closed");
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ parentClosed: true });
  } finally {
    await finishRealClientHarness(harness);
  }
});
