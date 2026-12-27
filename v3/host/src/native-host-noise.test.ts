import { test, expect } from "bun:test";
import { nativeHostNoiseDeclaration } from "./native-host-noise.ts";

test("native Noise custody encodes explicit modes and returns the suite-bound declaration", () => {
  const uid = "host_018f1e2d3c4b7a69b887766554433221";
  for (const [mode, byte] of [["load", 0], ["create", 1]] as const) {
    const result = nativeHostNoiseDeclaration({ request(operation, body) {
      expect(operation).toBe(38);
      expect(body).toEqual(Buffer.concat([Buffer.from([byte, 0, 37]), Buffer.from(uid)]));
      return Uint8Array.from({ length: 32 }, (_, i) => i);
    } }, uid, mode);
    expect(Buffer.from(result.fingerprintSha256).toString("hex")).toBe("6911991df48296c978757127b0e06cf2987d905695840cc2285beedd754c2845");
  }
  let calls = 0;
  expect(() => nativeHostNoiseDeclaration({ request() { calls++; throw new Error("missing"); } }, uid, "load")).toThrow("missing");
  expect(calls).toBe(1);
  expect(() => nativeHostNoiseDeclaration({ request() { return new Uint8Array(31); } }, uid, "load")).toThrow();
});
