import { readFileSync } from "node:fs";


export interface Fixture {
  readonly schema_version: number;
  readonly test_only: boolean;
  readonly hello: string;
  readonly hello_ack: string;
  readonly assert_request: string;
  readonly assert_success_response: string;
  readonly reserve_response: string;
  readonly create_request: string;
  readonly descriptor_response: string;
  readonly public_key_request: string;
  readonly public_key_response: string;
  readonly sign_request: string;
  readonly signature_response: string;
  readonly destroy_request: string;
  readonly destroy_success_response: string;
  readonly not_found_response: string;
  readonly invalid_response: string;
  readonly unavailable_response: string;
  readonly failure_response: string;
  readonly worker_absence_request: string;
  readonly worker_absence_response: string;
  readonly worker_recovery_successor_teardown_request: string;
  readonly worker_recovery_successor_teardown_response: string;
  readonly local_owner_bootstrap_key_request: string;
  readonly local_owner_bootstrap_key_response: string;
  readonly fatal: string;
  readonly ready: string;
}

export const fixture = JSON.parse(readFileSync(
  new URL("../../conformance/fixtures/v1/native-host-bridge.json", import.meta.url),
  "utf8",
)) as Fixture;
export const nonce = Uint8Array.from({ length: 16 }, (_, index) => index);
export const handle = "hsk_test_fixture_only";
export const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xa0 + index);
export const signature = Uint8Array.from({ length: 64 }, (_, index) => 0x40 + index);
export const bundlePayload = concat(
  new TextEncoder().encode("spaces.v1/bundle\0"),
  Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index),
);
export const hello = {
  launchNonce: nonce,
  lockIdentity: {
    device: 0x0102_0304_0506_0708n,
    inode: 0x1112_1314_1516_1718n,
    userId: 501,
    permissions: 0o600,
    linkCount: 1,
  },
  databasePath: "/tmp/HostRuntime/host-security.sqlite",
  parentProcessId: 1234,
  childProcessId: 5678,
  codexProfileBootstrap: { state: 0, reason: 0 },
  claudeProfileObservation: { state: 0, reason: 0 },
} as const;

export function bytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

export function hex(value: Uint8Array): string {
  return Buffer.from(value).toString("hex");
}

export function lengthPrefixed(value: Uint8Array): Uint8Array {
  if (value.byteLength > 0xffff) throw new Error("test fixture field too large");
  return concat(new Uint8Array([value.byteLength >>> 8, value.byteLength & 0xff]), value);
}

export function concat(...values: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((total, value) => total + value.byteLength, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.byteLength;
  }
  return result;
}

export function lockIdentityBody(): Uint8Array {
  return bytes("01020304050607081112131415161718000001f501800001");
}
