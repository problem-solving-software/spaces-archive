import { expect, test } from "bun:test";
import { NativeHostIntelligenceBridge } from "./native-host-intelligence-bridge.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";

test("availability uses a distinct empty control request and exact state", async () => {
  for (const [byte, expected] of [[1, "AVAILABLE"], [2, "PROVIDER_UNAVAILABLE"], [3, "DEVICE_NOT_ELIGIBLE"], [4, "NOT_ENABLED"], [5, "MODEL_NOT_READY"]] as const) {
    const bridge = new NativeHostIntelligenceBridge({
      controlRequest: async (operation, body) => {
        expect(operation).toBe(NativeHostBridgeOperation.INTELLIGENCE_AVAILABILITY);
        expect(body.byteLength).toBe(0);
        return new Uint8Array([byte]);
      },
    });
    expect(await bridge.availability()).toBe(expected);
  }
});

test("availability rejects missing, unknown and trailing response bytes", async () => {
  for (const bytes of [[], [0], [6], [255], [1, 0]]) {
    const bridge = new NativeHostIntelligenceBridge({ controlRequest: async () => new Uint8Array(bytes) });
    await expect(bridge.availability()).rejects.toThrow();
  }
});

test("availability preserves transport failure instead of inventing provider state", async () => {
  const failure = new Error("transport failed");
  const bridge = new NativeHostIntelligenceBridge({ controlRequest: async () => { throw failure; } });
  await expect(bridge.availability()).rejects.toBe(failure);
});
