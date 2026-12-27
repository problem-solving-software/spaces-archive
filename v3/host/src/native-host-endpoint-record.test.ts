import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  NativeHostEndpointRecord,
  NativeHostEndpointRecordError,
} from "./native-host-endpoint-record.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true });
  }
});

function fixture(): { root: string; runtime: string } {
  const root = mkdtempSync(join(tmpdir(), "spaces-native-endpoint-"));
  roots.push(root);
  const runtime = join(root, "HostRuntime");
  mkdirSync(runtime, { mode: 0o700 });
  chmodSync(runtime, 0o700);
  return { root, runtime };
}

describe("native Host endpoint record", () => {
  test("publishes the exact SPEP v1 big-endian port and removes it", () => {
    const { runtime } = fixture();
    const record = new NativeHostEndpointRecord(runtime);

    record.publish(0x2263);

    expect([...readFileSync(join(runtime, "host-endpoint.v1"))]).toEqual([
      0x53, 0x50, 0x45, 0x50, 0x00, 0x01, 0x22, 0x63,
    ]);
    const status = lstatSync(join(runtime, "host-endpoint.v1"));
    expect(status.isFile()).toBe(true);
    expect(status.mode & 0o777).toBe(0o600);
    expect(status.nlink).toBe(1);

    record.remove();
    expect(record.currentPort()).toBeUndefined();
    record.remove();
  });

  test("rejects zero, overflow, fractional, and unsafe runtime directories", () => {
    const { runtime } = fixture();
    const record = new NativeHostEndpointRecord(runtime);
    for (const port of [0, 65_536, 1.5, Number.NaN]) {
      expect(() => record.publish(port)).toThrow(NativeHostEndpointRecordError);
    }

    chmodSync(runtime, 0o755);
    expect(() => record.publish(8787)).toThrow("runtime directory is unsafe");
  });

  test("never follows or removes a forged endpoint symlink", () => {
    const { root, runtime } = fixture();
    const target = join(root, "target");
    writeFileSync(target, "preserve", { mode: 0o600 });
    symlinkSync(target, join(runtime, "host-endpoint.v1"));
    const record = new NativeHostEndpointRecord(runtime);

    expect(() => record.currentPort()).toThrow("endpoint record is unsafe");
    expect(() => record.remove()).toThrow("endpoint record is unsafe");
    expect(readFileSync(target, "utf8")).toBe("preserve");
  });

  test("rejects malformed fixed-width records before removal", () => {
    const { runtime } = fixture();
    const path = join(runtime, "host-endpoint.v1");
    writeFileSync(
      path,
      new Uint8Array([0x53, 0x50, 0x45, 0x50, 0, 2, 0x22, 0x63]),
      { mode: 0o600 },
    );
    chmodSync(path, 0o600);
    const record = new NativeHostEndpointRecord(runtime);

    expect(() => record.currentPort()).toThrow("endpoint record is malformed");
    expect(() => record.remove()).toThrow("endpoint record is malformed");
  });
});
