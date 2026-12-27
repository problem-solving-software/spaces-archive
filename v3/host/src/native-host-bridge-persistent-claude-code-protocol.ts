import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";

const HEADER_SIZE = 36;
const WORKER_BODY_SIZE = 1024 * 1024;
const SEAL_DIGEST_BYTES = 32;
const SELECTOR_BYTES = new TextEncoder().encode(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF);

export const NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_SELECTOR =
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF;
export const NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_PREFIX_SIZE =
  8 + 2 + SELECTOR_BYTES.byteLength + SEAL_DIGEST_BYTES;
export const NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_FIXED_PREFIX_LENGTH =
  HEADER_SIZE + 8 + 2 + SEAL_DIGEST_BYTES;
export const NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD =
  HEADER_SIZE + NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_PREFIX_SIZE +
  WORKER_BODY_SIZE - NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_FIXED_PREFIX_LENGTH;

export function encodeNativeHostPersistentClaudeCodeWorkerStartBody(
  generation: bigint,
  body: Uint8Array<ArrayBufferLike>,
  sealSha256: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  if (
    generation < 1n || generation > 0xffff_ffff_ffff_ffffn ||
    body.byteLength === 0 ||
    body.byteLength > WORKER_BODY_SIZE - NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_FIXED_PREFIX_LENGTH ||
    sealSha256.byteLength !== SEAL_DIGEST_BYTES
  ) throw new NativeHostBridgeError("invalid");
  const encoded = new Uint8Array(
    NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_PREFIX_SIZE + body.byteLength,
  );
  const view = new DataView(encoded.buffer);
  view.setBigUint64(0, generation, false);
  view.setUint16(8, SELECTOR_BYTES.byteLength, false);
  encoded.set(SELECTOR_BYTES, 10);
  encoded.set(sealSha256, 10 + SELECTOR_BYTES.byteLength);
  encoded.set(body, NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_PREFIX_SIZE);
  return encoded;
}
