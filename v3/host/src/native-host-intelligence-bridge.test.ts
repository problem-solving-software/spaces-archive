import { describe, expect, test } from "bun:test";
import {
  decodeIntelligencePromptResponse,
  encodeIntelligencePromptRequest,
  NativeHostIntelligenceBridge,
} from "./native-host-intelligence-bridge.ts";
import {
  decodeNativeHostBridgeFrame,
  encodeNativeHostBridgeFrame,
  NativeHostBridgeKind,
  NativeHostBridgeOperation,
  NativeHostBridgeStatus,
} from "./native-host-bridge-protocol.ts";
import {
  createRealClientHarness,
  finishRealClientHarness,
  withHarnessDeadline,
} from "./native-host-bridge-real-client-harness.ts";

const turnUid = "trn_0192f1d0-0000-7000-8000-000000000001";

describe("Foundation Models bridge codec", () => {
  test("encodes the two request maxima and rejects an empty prompt", () => {
    const prompt = "x".repeat(65_536);
    expect(encodeIntelligencePromptRequest({ turnUid, modelRef: "model", prompt }).byteLength)
      .toBeGreaterThan(65_536);
    expect(() => encodeIntelligencePromptRequest({ turnUid, modelRef: "model", prompt: "" }))
      .toThrow();
  });

  test("decodes usage-present completed text and validates outcome consistency", () => {
    const bridge = new NativeHostIntelligenceBridge({
        controlRequest: async () => Uint8Array.from([
        1, 1,
        0, 0, 0, 0, 0, 0, 0, 3,
        0, 0, 0, 0, 0, 0, 0, 5,
        ...new TextEncoder().encode("hello"),
      ]),
    });
    return expect(bridge.prompt({ turnUid, modelRef: "model", prompt: "hi" }))
      .resolves.toEqual({ outcome: "COMPLETED", inputTokens: 3n, outputTokens: 5n, text: "hello" });
  });

  test("rejects malformed UTF-8 and non-completed text", () => {
    expect(() => decodeIntelligencePromptResponse(Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])))
      .toThrow();
    expect(() => decodeIntelligencePromptResponse(Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff])))
      .toThrow();
  });

  test("sends operation 25 on descriptor 5 through the real client", async () => {
    const harness = await createRealClientHarness("completed");
    let mainBytes = 0;
    harness.main.on("data", (data) => { mainBytes += data.length; });
    const framePromise = new Promise<ReturnType<typeof decodeNativeHostBridgeFrame>>((resolve, reject) => {
      let buffered = Buffer.alloc(0);
      harness.control.on("data", (data) => {
        buffered = Buffer.concat([buffered, Buffer.from(data)]);
        if (buffered.byteLength >= 4 && buffered.byteLength >= 4 + buffered.readUInt32BE(0)) {
          try { resolve(decodeNativeHostBridgeFrame(new Uint8Array(buffered))); }
          catch (error) { reject(error); }
        }
      });
    });
    try {
      const request = await framePromise;
      expect(request.operation).toBe(NativeHostBridgeOperation.INTELLIGENCE_PROMPT);
      expect(request.body.byteLength).toBeGreaterThan(0);
      const body = Uint8Array.from([1, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 5, 104, 101, 108, 108, 111]);
      harness.control.write(Buffer.from(encodeNativeHostBridgeFrame({ kind: NativeHostBridgeKind.RESPONSE, launchNonce: request.launchNonce, requestId: request.requestId, operation: request.operation, status: NativeHostBridgeStatus.OK, body })));
      const result = await withHarnessDeadline(harness.done, "done");
      expect(JSON.parse(result.stdout.trim())).toEqual({ outcome: "COMPLETED", inputTokens: 3, outputTokens: 5, text: "hello" });
      expect(mainBytes).toBe(0);
      expect(result.exitCode).toBe(0);
    } finally {
      await finishRealClientHarness(harness);
    }
  });

  test("rejects an oversized request before writing a control frame", async () => {
    const harness = await createRealClientHarness("oversized-request");
    let controlBytes = 0;
    harness.control.on("data", (data) => { controlBytes += data.length; });
    try {
      const result = await withHarnessDeadline(harness.done, "done");
      expect(JSON.parse(result.stdout.trim())).toEqual({ error: "malformed" });
      expect(controlBytes).toBe(0);
      expect(result.exitCode).toBe(1);
    } finally {
      await finishRealClientHarness(harness);
    }
  });

  test("rejects an oversized reply and closes the client", async () => {
    const harness = await createRealClientHarness("malformed-reply");
    const framePromise = new Promise<ReturnType<typeof decodeNativeHostBridgeFrame>>((resolve, reject) => {
      let buffered = Buffer.alloc(0);
      harness.control.on("data", (data) => {
        buffered = Buffer.concat([buffered, Buffer.from(data)]);
        if (buffered.byteLength >= 4 && buffered.byteLength >= 4 + buffered.readUInt32BE(0)) {
          try { resolve(decodeNativeHostBridgeFrame(new Uint8Array(buffered))); } catch (error) { reject(error); }
        }
      });
    });
    try {
      const request = await framePromise;
      const raw = new Uint8Array(4 + 36 + 262_365);
      new DataView(raw.buffer).setUint32(0, 36 + 262_365, false);
      raw.set(encodeNativeHostBridgeFrame({ kind: NativeHostBridgeKind.RESPONSE, launchNonce: request.launchNonce, requestId: request.requestId, operation: request.operation, status: NativeHostBridgeStatus.OK, body: new Uint8Array() }).slice(4), 4);
      harness.control.write(Buffer.from(raw));
      const result = await withHarnessDeadline(harness.done, "done");
      expect(JSON.parse(result.stdout.trim())).toEqual({ error: "malformed" });
      expect(result.exitCode).toBe(1);
    } finally {
      await finishRealClientHarness(harness);
    }
  });
});
