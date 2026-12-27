import { expect, test } from "bun:test";
import {
  encodeNativeHostBridgeFrame, NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";
import { createRealClientHarness, finishRealClientHarness, nextFrame, withHarnessDeadline } from "./native-host-bridge-real-client-harness.ts";

test("Claude op29 admission blocks ordinary start, preserves control, then releases for start", async () => {
  const harness = await createRealClientHarness("claude-probe-admission");
  try {
    const probe = await nextFrame(harness.main);
    expect(probe.operation).toBe(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT);
    expect(probe.kind).toBe(NativeHostBridgeKind.REQUEST);

    const availability = await nextFrame(harness.control);
    expect(availability.operation).toBe(NativeHostBridgeOperation.INTELLIGENCE_AVAILABILITY);
    harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: availability.launchNonce,
      requestId: availability.requestId, operation: availability.operation,
      status: NativeHostBridgeStatus.OK, body: Uint8Array.of(2),
    })));
    harness.main.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: probe.launchNonce,
      requestId: probe.requestId, operation: probe.operation,
      status: NativeHostBridgeStatus.OK, body: new Uint8Array(),
    })));

    const start = await withHarnessDeadline(nextFrame(harness.main), "post-probe-start");
    expect(start.operation).toBe(NativeHostBridgeOperation.WORKER_START);
    harness.main.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: start.launchNonce,
      requestId: start.requestId, operation: start.operation,
      status: NativeHostBridgeStatus.OK, body: Uint8Array.of(1),
    })));
    const finish = await withHarnessDeadline(nextFrame(harness.control), "finish");
    expect(finish.operation).toBe(NativeHostBridgeOperation.WORKER_FINISH);
    harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({
      kind: NativeHostBridgeKind.RESPONSE, launchNonce: finish.launchNonce,
      requestId: finish.requestId, operation: finish.operation,
      status: NativeHostBridgeStatus.OK, body: new Uint8Array(),
    })));
    const result = await withHarnessDeadline(harness.done, "claude-probe-admission");
    expect(result.exitCode, `${result.stdout}${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      startRejected: true, controlLength: 1, probeLength: 0, nextLength: 1, finishLength: 0, custodyReleased: true,
    });
  } finally {
    await finishRealClientHarness(harness);
  }
});
