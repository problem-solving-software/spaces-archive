import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";

const MAX_PATH_BYTES = 1024;
const MAX_IDENTITY_BYTES = 128;
const MAX_VERSION_BYTES = 256;
const CDHASH_BYTES = 20;

export interface NativeHostClaudeCodePreflightEvidence {
  readonly canonicalExecutablePath: string;
  readonly signingIdentifier: string;
  readonly teamIdentifier: string;
  readonly hardenedRuntime: boolean;
  readonly version: string;
  readonly cdHash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationTimeSeconds: bigint;
  readonly modificationTimeNanoseconds: number;
}

export function encodeNativeHostClaudeCodePreflightEvidenceBody(
  evidence: NativeHostClaudeCodePreflightEvidence,
): Uint8Array {
  if (
    evidence.cdHash.byteLength !== CDHASH_BYTES ||
    !Number.isSafeInteger(evidence.modificationTimeNanoseconds) ||
    evidence.modificationTimeNanoseconds < 0 ||
    evidence.modificationTimeNanoseconds >= 1_000_000_000
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  const writer = new BodyWriter();
  writer.text(evidence.canonicalExecutablePath, MAX_PATH_BYTES);
  writer.text(evidence.signingIdentifier, MAX_IDENTITY_BYTES);
  writer.text(evidence.teamIdentifier, MAX_IDENTITY_BYTES);
  writer.uint8(evidence.hardenedRuntime ? 1 : 0);
  writer.text(evidence.version, MAX_VERSION_BYTES);
  writer.bytes(evidence.cdHash, CDHASH_BYTES);
  writer.uint64(evidence.device);
  writer.uint64(evidence.inode);
  writer.uint64(evidence.size);
  writer.uint64(evidence.modificationTimeSeconds);
  writer.uint32(evidence.modificationTimeNanoseconds);
  return writer.finish();
}

export function decodeNativeHostClaudeCodePreflightEvidenceBody(
  body: Uint8Array,
): NativeHostClaudeCodePreflightEvidence {
  const reader = new BodyReader(body);
  const canonicalExecutablePath = reader.text(MAX_PATH_BYTES);
  const signingIdentifier = reader.text(MAX_IDENTITY_BYTES);
  const teamIdentifier = reader.text(MAX_IDENTITY_BYTES);
  const hardenedRuntime = reader.uint8();
  if (hardenedRuntime !== 0 && hardenedRuntime !== 1) {
    throw new NativeHostBridgeError("protocol");
  }
  const version = reader.text(MAX_VERSION_BYTES);
  const cdHash = reader.bytes(CDHASH_BYTES);
  if (cdHash.byteLength !== CDHASH_BYTES) {
    throw new NativeHostBridgeError("protocol");
  }
  const device = reader.uint64();
  const inode = reader.uint64();
  const size = reader.uint64();
  const modificationTimeSeconds = reader.uint64();
  const modificationTimeNanoseconds = reader.uint32();
  if (modificationTimeNanoseconds >= 1_000_000_000) {
    throw new NativeHostBridgeError("protocol");
  }
  reader.requireEnd();
  return {
    canonicalExecutablePath,
    signingIdentifier,
    teamIdentifier,
    hardenedRuntime: hardenedRuntime === 1,
    version,
    cdHash,
    device,
    inode,
    size,
    modificationTimeSeconds,
    modificationTimeNanoseconds,
  };
}
