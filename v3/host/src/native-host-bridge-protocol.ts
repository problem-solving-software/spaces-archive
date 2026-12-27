import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validateClaudeAccountProbeFrame, validateClaudeEnrollmentStartFrame } from "./native-host-bridge-claude-code-operation.ts";
import { maximumPayloadForOperation } from "./native-host-bridge-payload-limits.ts";
export { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";
export { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { INSTALLED_CODEX_SEAL_BYTES } from "../../shared/ts/installed-codex-seal.ts";
export { encodeNativeHostPersistentClaudeCodeWorkerStartBody, NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_SELECTOR, NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_PREFIX_SIZE, NATIVE_HOST_BRIDGE_PERSISTENT_CLAUDE_CODE_FIXED_PREFIX_LENGTH, NATIVE_HOST_BRIDGE_MAX_CLAUDE_CODE_PAYLOAD } from "./native-host-bridge-persistent-claude-code-protocol.ts";
export const NATIVE_HOST_BRIDGE_FD = 3;
export const NATIVE_HOST_LOCK_FD = 4;
export const NATIVE_HOST_CONTROL_FD = 5;
export const NATIVE_HOST_BRIDGE_HEADER_SIZE = 36;
export const NATIVE_HOST_BRIDGE_MAX_CONTROL_PAYLOAD = 4096;
export const NATIVE_HOST_BRIDGE_MAX_WORKER_BODY = 1024 * 1024;
export const NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE =
  INSTALLED_CODEX_SEAL_BYTES;
export const NATIVE_HOST_BRIDGE_WORKER_START_PREFIX_SIZE = 8;
export const NATIVE_HOST_BRIDGE_PERSISTENT_CODEX_SELECTOR =
  CODEX_PERSISTENT_PROVIDER_STATE_REF;
export const NATIVE_HOST_BRIDGE_CODEX_SEAL_SHA256_BYTES = 32;
const PERSISTENT_CODEX_SELECTOR_BYTES = new TextEncoder().encode(
  NATIVE_HOST_BRIDGE_PERSISTENT_CODEX_SELECTOR,
);
export const NATIVE_HOST_BRIDGE_PERSISTENT_WORKER_START_PREFIX_SIZE =
  8 + 2 + PERSISTENT_CODEX_SELECTOR_BYTES.byteLength +
  NATIVE_HOST_BRIDGE_CODEX_SEAL_SHA256_BYTES;
export const NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE = 40;
export const NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE = 8;
export const NATIVE_HOST_BRIDGE_LOCAL_OWNER_BOOTSTRAP_KEY_BODY_SIZE = 33;
export const NATIVE_HOST_BRIDGE_MAX_WORKER_ENVELOPE_PAYLOAD =
  NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_MAX_WORKER_BODY +
  NATIVE_HOST_BRIDGE_WORKER_START_PREFIX_SIZE;
const NATIVE_HOST_BRIDGE_MAX_PERSISTENT_CODEX_WORKER_BODY =
  NATIVE_HOST_BRIDGE_MAX_WORKER_ENVELOPE_PAYLOAD - NATIVE_HOST_BRIDGE_HEADER_SIZE -
  NATIVE_HOST_BRIDGE_PERSISTENT_WORKER_START_PREFIX_SIZE;
export const NATIVE_HOST_BRIDGE_MAX_PAYLOAD =
  NATIVE_HOST_BRIDGE_HEADER_SIZE + NATIVE_HOST_BRIDGE_MAX_WORKER_BODY +
  NATIVE_HOST_BRIDGE_PERSISTENT_WORKER_START_PREFIX_SIZE;
export const NATIVE_HOST_BRIDGE_VERSION = 1;
const MAGIC = new Uint8Array([0x53, 0x50, 0x4e, 0x42]);
const MAX_REQUEST_ID = 0xffff_ffff_ffff_ffffn;
const MAX_HANDLE_BYTES = 128;
const MAX_DATABASE_PATH_BYTES = 1024;
const MAX_CODEX_EXECUTABLE_PATH_BYTES = 1024;
const MAX_CODEX_VERSION_BYTES = 256;
const MAX_CODEX_IDENTITY_BYTES = 128;
const CODEX_SCHEMA_DIGEST_BYTES = 32;
const CODEX_CDHASH_BYTES = 20;
export enum NativeHostBridgeKind {
  HELLO = 1,
  HELLO_ACK = 2,
  REQUEST = 3,
  RESPONSE = 4,
  READY = 5,
  FATAL = 6,
}
export { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
export enum NativeHostBridgeStatus {
  OK = 0,
  NOT_FOUND = 1,
  INVALID = 2,
  UNAVAILABLE = 3,
  FAILURE = 4,
}
export enum NativeHostBridgeSigningAlgorithm {
  ED25519 = 1,
}

export interface NativeHostBridgeFrame {
  readonly kind: NativeHostBridgeKind;
  readonly launchNonce: Uint8Array;
  readonly requestId: bigint;
  readonly operation: NativeHostBridgeOperation;
  readonly status: NativeHostBridgeStatus;
  readonly body: Uint8Array;
}

export interface NativeHostLockIdentity {
  readonly device: bigint;
  readonly inode: bigint;
  readonly userId: number;
  readonly permissions: number;
  readonly linkCount: number;
}

export interface NativeHostBridgeHello {
  readonly launchNonce: Uint8Array;
  readonly lockIdentity: NativeHostLockIdentity;
  readonly databasePath: string;
  readonly parentProcessId: number;
  readonly childProcessId: number;
  readonly claudeProfileObservation: NativeHostBridgeHello["codexProfileBootstrap"];
  readonly codexProfileBootstrap: Readonly<{
    state: NativeHostCodexProfileState;
    reason: NativeHostCodexProfileReason;
  }>;
}

export enum NativeHostCodexProfileState {
  UNKNOWN = 0, ABSENT = 1, PARTIAL = 2, UNSAFE = 3, READY = 4,
}

export enum NativeHostCodexProfileReason {
  NONE = 0, OWNER = 1, MODE = 2, SYMLINK = 3, ANCESTOR = 4, NONEMPTY_PARTIAL = 5,
}

export function nativeHostCodexProfileReady(
  projection: NativeHostBridgeHello["codexProfileBootstrap"],
): boolean {
  return projection.state === NativeHostCodexProfileState.READY;
}

export interface NativeHostLocalOwnerBootstrapKey {
  readonly algorithm: NativeHostBridgeSigningAlgorithm.ED25519;
  readonly publicKey: Uint8Array;
}

/** Public, bounded evidence returned by the native Codex preflight probe. */
export interface NativeHostCodexPreflightEvidence {
  readonly canonicalExecutablePath: string;
  readonly signingIdentifier: string;
  readonly teamIdentifier: string;
  readonly hardenedRuntime: boolean;
  readonly version: string;
  readonly schemaSha256: Uint8Array;
  readonly v2SchemaSha256: Uint8Array;
  readonly cdHash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationTimeSeconds: bigint;
  readonly modificationTimeNanoseconds: number;
}

export class NativeHostBridgeRequestSequence {
  #nextRequestId: bigint | undefined;

  constructor(nextRequestId = 1n) {
    if (nextRequestId < 1n || nextRequestId > MAX_REQUEST_ID) {
      throw new NativeHostBridgeError("invalid");
    }
    this.#nextRequestId = nextRequestId;
  }

  take(): bigint {
    const requestId = this.#nextRequestId;
    if (requestId === undefined) throw new NativeHostBridgeError("protocol");
    this.#nextRequestId = requestId === MAX_REQUEST_ID
      ? undefined
      : requestId + 1n;
    return requestId;
  }
}


export function encodeNativeHostBridgeFrame(
  frame: NativeHostBridgeFrame,
): Uint8Array {
  if (frame.launchNonce.byteLength !== 16) throw new NativeHostBridgeError("malformed");
  if (
    !enumValue(NativeHostBridgeKind, frame.kind) ||
    !enumValue(NativeHostBridgeOperation, frame.operation) ||
    !enumValue(NativeHostBridgeStatus, frame.status) ||
    frame.requestId < 0n || frame.requestId > 0xffff_ffff_ffff_ffffn
  ) throw new NativeHostBridgeError("malformed");
  if (
    frame.body.byteLength + NATIVE_HOST_BRIDGE_HEADER_SIZE >
      maximumPayloadForOperation(frame.operation)
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  validateClaudeAccountProbeFrame(frame.kind, frame.operation, frame.status, frame.body);
  validateClaudeEnrollmentStartFrame(frame.kind, frame.operation, frame.status, frame.body);
  if (
    (frame.operation === NativeHostBridgeOperation.CODEX_PREFLIGHT || frame.operation === NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT) &&
    frame.kind !== NativeHostBridgeKind.REQUEST &&
    frame.kind !== NativeHostBridgeKind.RESPONSE
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  if (
    (frame.operation === NativeHostBridgeOperation.CODEX_PREFLIGHT || frame.operation === NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT) &&
    frame.kind === NativeHostBridgeKind.REQUEST &&
    frame.body.byteLength !== 0
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  if (
    (frame.operation === NativeHostBridgeOperation.WORKER_FORCE_CLEANUP ||
      frame.operation === NativeHostBridgeOperation.WORKER_PROVE_ABSENCE) &&
    (frame.kind === NativeHostBridgeKind.REQUEST ||
      (frame.kind === NativeHostBridgeKind.RESPONSE &&
        frame.status === NativeHostBridgeStatus.OK)) &&
    frame.body.byteLength !== (frame.operation ===
        NativeHostBridgeOperation.WORKER_FORCE_CLEANUP
      ? NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE
      : NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE)
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  const payloadLength = NATIVE_HOST_BRIDGE_HEADER_SIZE + frame.body.byteLength;
  const encoded = new Uint8Array(4 + payloadLength);
  const view = new DataView(encoded.buffer);
  view.setUint32(0, payloadLength, false);
  encoded.set(MAGIC, 4);
  view.setUint16(8, NATIVE_HOST_BRIDGE_VERSION, false);
  view.setUint8(10, frame.kind);
  view.setUint8(11, 0);
  encoded.set(frame.launchNonce, 12);
  view.setBigUint64(28, frame.requestId, false);
  view.setUint16(36, frame.operation, false);
  view.setUint16(38, frame.status, false);
  encoded.set(frame.body, 40);
  return encoded;
}

export function decodeNativeHostBridgeFrame(encoded: Uint8Array): NativeHostBridgeFrame {
  if (encoded.byteLength < 4 + NATIVE_HOST_BRIDGE_HEADER_SIZE) {
    throw new NativeHostBridgeError("malformed");
  }
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const payloadLength = view.getUint32(0, false);
  if (
    payloadLength !== encoded.byteLength - 4 ||
    payloadLength < NATIVE_HOST_BRIDGE_HEADER_SIZE ||
    payloadLength > NATIVE_HOST_BRIDGE_MAX_PAYLOAD ||
    !equalBytes(encoded.subarray(4, 8), MAGIC) ||
    view.getUint16(8, false) !== NATIVE_HOST_BRIDGE_VERSION ||
    view.getUint8(11) !== 0
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  const kind = view.getUint8(10);
  const operation = view.getUint16(36, false);
  const status = view.getUint16(38, false);
  if (!enumValue(NativeHostBridgeKind, kind) ||
      !enumValue(NativeHostBridgeOperation, operation) ||
      !enumValue(NativeHostBridgeStatus, status)) {
    throw new NativeHostBridgeError("malformed");
  }
  validateClaudeAccountProbeFrame(kind as NativeHostBridgeKind, operation as NativeHostBridgeOperation,
    status as NativeHostBridgeStatus, encoded.slice(40));
  validateClaudeEnrollmentStartFrame(kind as NativeHostBridgeKind, operation as NativeHostBridgeOperation,
    status as NativeHostBridgeStatus, encoded.slice(40));
  if (payloadLength > maximumPayloadForOperation(operation as NativeHostBridgeOperation)) {
    throw new NativeHostBridgeError("malformed");
  }
  if (
    (operation === NativeHostBridgeOperation.CODEX_PREFLIGHT || operation === NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT) &&
    kind !== NativeHostBridgeKind.REQUEST &&
    kind !== NativeHostBridgeKind.RESPONSE
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  if (
    (operation === NativeHostBridgeOperation.CODEX_PREFLIGHT || operation === NativeHostBridgeOperation.CLAUDE_CODE_PREFLIGHT) &&
    kind === NativeHostBridgeKind.REQUEST &&
    payloadLength !== NATIVE_HOST_BRIDGE_HEADER_SIZE
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  if (
    (operation === NativeHostBridgeOperation.WORKER_FORCE_CLEANUP ||
      operation === NativeHostBridgeOperation.WORKER_PROVE_ABSENCE) &&
    (kind === NativeHostBridgeKind.REQUEST ||
      (kind === NativeHostBridgeKind.RESPONSE &&
        status === NativeHostBridgeStatus.OK)) &&
    payloadLength !== NATIVE_HOST_BRIDGE_HEADER_SIZE +
      (operation === NativeHostBridgeOperation.WORKER_FORCE_CLEANUP
        ? NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE
        : NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE)
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  return {
    kind,
    launchNonce: encoded.slice(12, 28),
    requestId: view.getBigUint64(28, false),
    operation,
    status,
    body: encoded.slice(40),
  };
}

export function encodeNativeHostBridgeHelloBody(
  hello: Omit<NativeHostBridgeHello, "launchNonce">,
): Uint8Array {
  const writer = new BodyWriter();
  writer.uint64(hello.lockIdentity.device);
  writer.uint64(hello.lockIdentity.inode);
  writer.uint32(hello.lockIdentity.userId);
  writer.uint16(hello.lockIdentity.permissions);
  writer.uint16(hello.lockIdentity.linkCount);
  writer.uint32(hello.parentProcessId);
  writer.uint32(hello.childProcessId);
  writer.text(hello.databasePath, MAX_DATABASE_PATH_BYTES);
  writer.uint8(hello.codexProfileBootstrap.state);
  writer.uint8(hello.codexProfileBootstrap.reason);
  writer.uint8(hello.claudeProfileObservation.state);
  writer.uint8(hello.claudeProfileObservation.reason);
  return writer.finish();
}

export function decodeNativeHostBridgeHelloBody(
  launchNonce: Uint8Array,
  body: Uint8Array,
): NativeHostBridgeHello {
  const reader = new BodyReader(body);
  const result: NativeHostBridgeHello = {
    launchNonce: new Uint8Array(launchNonce),
    lockIdentity: {
      device: reader.uint64(),
      inode: reader.uint64(),
      userId: reader.uint32(),
      permissions: reader.uint16(),
      linkCount: reader.uint16(),
    },
    parentProcessId: reader.uint32(),
    childProcessId: reader.uint32(),
    databasePath: reader.text(MAX_DATABASE_PATH_BYTES),
    codexProfileBootstrap: decodeCodexProfileBootstrap(reader.uint8(), reader.uint8()),
    claudeProfileObservation: decodeCodexProfileBootstrap(reader.uint8(), reader.uint8()),
  };
  reader.requireEnd();
  return result;
}

function decodeCodexProfileBootstrap(
  stateValue: number,
  reasonValue: number,
): NativeHostBridgeHello["codexProfileBootstrap"] {
  if (stateValue > NativeHostCodexProfileState.READY
    || reasonValue > NativeHostCodexProfileReason.NONEMPTY_PARTIAL) throw new Error("malformed frame");
  const state = stateValue as NativeHostCodexProfileState;
  const reason = reasonValue as NativeHostCodexProfileReason;
  if ((state === NativeHostCodexProfileState.UNSAFE) !== (reason !== NativeHostCodexProfileReason.NONE)) {
    throw new Error("malformed frame");
  }
  return { state, reason };
}

export function encodeNativeHostBridgeTextBody(value: string): Uint8Array {
  const writer = new BodyWriter();
  writer.text(value, MAX_HANDLE_BYTES);
  return writer.finish();
}

export function encodeNativeHostBridgeDescriptorBody(
  handle: string,
  algorithm: 1 | 2,
  protection: 1 | 2,
  publicKey: Uint8Array,
): Uint8Array {
  const writer = new BodyWriter();
  writer.text(handle, MAX_HANDLE_BYTES);
  writer.uint8(algorithm);
  writer.uint8(protection);
  writer.bytes(publicKey, 65);
  return writer.finish();
}

export function encodeNativeHostBridgeSignatureBody(signature: Uint8Array): Uint8Array {
  if (signature.byteLength !== 64) throw new NativeHostBridgeError("malformed");
  const writer = new BodyWriter();
  writer.bytes(signature, 64);
  return writer.finish();
}

/** Binds an opaque generated lease body to the coordinator generation. */
export function encodeNativeHostWorkerStartBody(
  generation: bigint,
  body: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  return encodeNativeHostWorkerEnvelope(generation, body);
}

/**
 * Binds the sole supported persistent Codex selector and opaque lease to one
 * generation. Operation 7 remains byte-for-byte unchanged.
 */
export function encodeNativeHostPersistentCodexWorkerStartBody(
  generation: bigint,
  body: Uint8Array<ArrayBufferLike>,
  installedCodexSealSha256: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  if (
    generation < 1n || generation > MAX_REQUEST_ID ||
    installedCodexSealSha256.byteLength !==
      NATIVE_HOST_BRIDGE_CODEX_SEAL_SHA256_BYTES
  ) {
    throw new NativeHostBridgeError("invalid");
  }
  if (body.byteLength === 0 ||
      body.byteLength > NATIVE_HOST_BRIDGE_MAX_PERSISTENT_CODEX_WORKER_BODY) {
    throw new NativeHostBridgeError("invalid");
  }
  const encoded = new Uint8Array(
    NATIVE_HOST_BRIDGE_PERSISTENT_WORKER_START_PREFIX_SIZE + body.byteLength,
  );
  const view = new DataView(encoded.buffer);
  view.setBigUint64(0, generation, false);
  view.setUint16(8, PERSISTENT_CODEX_SELECTOR_BYTES.byteLength, false);
  encoded.set(PERSISTENT_CODEX_SELECTOR_BYTES, 10);
  encoded.set(
    installedCodexSealSha256,
    10 + PERSISTENT_CODEX_SELECTOR_BYTES.byteLength,
  );
  encoded.set(body, NATIVE_HOST_BRIDGE_PERSISTENT_WORKER_START_PREFIX_SIZE);
  return encoded;
}

/** Binds an opaque generated interruption body to the active generation. */
export function encodeNativeHostWorkerInterruptBody(
  generation: bigint,
  body: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  return encodeNativeHostWorkerEnvelope(generation, body);
}

/** Binds trusted forced cleanup to one generation and durable interruption. */
export function encodeNativeHostWorkerForceCleanupBody(
  generation: bigint,
  interruptionSha256: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  if (
    generation < 1n || generation > MAX_REQUEST_ID ||
    interruptionSha256.byteLength !== 32
  ) {
    throw new NativeHostBridgeError("invalid");
  }
  const encoded = new Uint8Array(NATIVE_HOST_BRIDGE_FORCE_CLEANUP_BODY_SIZE);
  new DataView(encoded.buffer).setBigUint64(0, generation, false);
  encoded.set(interruptionSha256, 8);
  return encoded;
}

/** Requests trusted direct-reap and process-group-absence proof for one generation. */
export function encodeNativeHostWorkerAbsenceBody(generation: bigint): Uint8Array {
  if (generation < 1n || generation > MAX_REQUEST_ID) {
    throw new NativeHostBridgeError("invalid");
  }
  const encoded = new Uint8Array(NATIVE_HOST_BRIDGE_ABSENCE_BODY_SIZE);
  new DataView(encoded.buffer).setBigUint64(0, generation, false);
  return encoded;
}

export function encodeNativeHostLocalOwnerBootstrapKeyBody(
  key: NativeHostLocalOwnerBootstrapKey,
): Uint8Array {
  if (
    key.algorithm !== NativeHostBridgeSigningAlgorithm.ED25519 ||
    key.publicKey.byteLength !== 32
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  const encoded = new Uint8Array(
    NATIVE_HOST_BRIDGE_LOCAL_OWNER_BOOTSTRAP_KEY_BODY_SIZE,
  );
  encoded[0] = key.algorithm;
  encoded.set(key.publicKey, 1);
  return encoded;
}

export function decodeNativeHostLocalOwnerBootstrapKeyBody(
  body: Uint8Array,
): NativeHostLocalOwnerBootstrapKey {
  if (
    body.byteLength !== NATIVE_HOST_BRIDGE_LOCAL_OWNER_BOOTSTRAP_KEY_BODY_SIZE ||
    body[0] !== NativeHostBridgeSigningAlgorithm.ED25519
  ) {
    throw new NativeHostBridgeError("protocol");
  }
  return {
    algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
    publicKey: body.slice(1),
  };
}

export function encodeNativeHostCodexPreflightEvidenceBody(
  evidence: NativeHostCodexPreflightEvidence,
): Uint8Array {
  if (
    evidence.schemaSha256.byteLength !== CODEX_SCHEMA_DIGEST_BYTES ||
    evidence.v2SchemaSha256.byteLength !== CODEX_SCHEMA_DIGEST_BYTES ||
    evidence.cdHash.byteLength !== CODEX_CDHASH_BYTES ||
    !Number.isSafeInteger(evidence.modificationTimeNanoseconds) ||
    evidence.modificationTimeNanoseconds < 0 ||
    evidence.modificationTimeNanoseconds > 999_999_999
  ) {
    throw new NativeHostBridgeError("malformed");
  }
  const writer = new BodyWriter();
  writer.text(evidence.canonicalExecutablePath, MAX_CODEX_EXECUTABLE_PATH_BYTES);
  writer.text(evidence.signingIdentifier, MAX_CODEX_IDENTITY_BYTES);
  writer.text(evidence.teamIdentifier, MAX_CODEX_IDENTITY_BYTES);
  writer.uint8(evidence.hardenedRuntime ? 1 : 0);
  writer.text(evidence.version, MAX_CODEX_VERSION_BYTES);
  writer.bytes(evidence.schemaSha256, CODEX_SCHEMA_DIGEST_BYTES);
  writer.bytes(evidence.v2SchemaSha256, CODEX_SCHEMA_DIGEST_BYTES);
  writer.bytes(evidence.cdHash, CODEX_CDHASH_BYTES);
  writer.uint64(evidence.device);
  writer.uint64(evidence.inode);
  writer.uint64(evidence.size);
  writer.uint64(evidence.modificationTimeSeconds);
  writer.uint32(evidence.modificationTimeNanoseconds);
  return writer.finish();
}

export function decodeNativeHostCodexPreflightEvidenceBody(
  body: Uint8Array,
): NativeHostCodexPreflightEvidence {
  const reader = new BodyReader(body);
  const canonicalExecutablePath = reader.text(MAX_CODEX_EXECUTABLE_PATH_BYTES);
  const signingIdentifier = reader.text(MAX_CODEX_IDENTITY_BYTES);
  const teamIdentifier = reader.text(MAX_CODEX_IDENTITY_BYTES);
  const hardenedRuntime = reader.uint8();
  if (hardenedRuntime !== 0 && hardenedRuntime !== 1) {
    throw new NativeHostBridgeError("protocol");
  }
  const version = reader.text(MAX_CODEX_VERSION_BYTES);
  const schemaSha256 = readExactBytes(reader, CODEX_SCHEMA_DIGEST_BYTES);
  const v2SchemaSha256 = readExactBytes(reader, CODEX_SCHEMA_DIGEST_BYTES);
  const cdHash = readExactBytes(reader, CODEX_CDHASH_BYTES);
  const device = reader.uint64();
  const inode = reader.uint64();
  const size = reader.uint64();
  const modificationTimeSeconds = reader.uint64();
  const modificationTimeNanoseconds = reader.uint32();
  if (modificationTimeNanoseconds > 999_999_999) {
    throw new NativeHostBridgeError("protocol");
  }
  reader.requireEnd();
  return {
    canonicalExecutablePath,
    signingIdentifier,
    teamIdentifier,
    hardenedRuntime: hardenedRuntime === 1,
    version,
    schemaSha256,
    v2SchemaSha256,
    cdHash,
    device,
    inode,
    size,
    modificationTimeSeconds,
    modificationTimeNanoseconds,
  };
}

function readExactBytes(reader: BodyReader, expectedLength: number): Uint8Array {
  const value = reader.bytes(expectedLength);
  if (value.byteLength !== expectedLength) {
    throw new NativeHostBridgeError("protocol");
  }
  return value;
}


function encodeNativeHostWorkerEnvelope(
  generation: bigint,
  body: Uint8Array<ArrayBufferLike>,
): Uint8Array {
  if (generation < 1n || generation > MAX_REQUEST_ID) {
    throw new NativeHostBridgeError("invalid");
  }
  requireWorkerBody(body);
  const encoded = new Uint8Array(NATIVE_HOST_BRIDGE_WORKER_START_PREFIX_SIZE + body.byteLength);
  new DataView(encoded.buffer).setBigUint64(0, generation, false);
  encoded.set(body, NATIVE_HOST_BRIDGE_WORKER_START_PREFIX_SIZE);
  return encoded;
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function responseStatusError(
  response: NativeHostBridgeFrame,
): NativeHostBridgeError | undefined {
  if (response.status === NativeHostBridgeStatus.OK) return undefined;
  if (response.body.byteLength !== 0) return new NativeHostBridgeError("protocol");
  switch (response.status) {
  case NativeHostBridgeStatus.NOT_FOUND:
    return new NativeHostBridgeError("not-found");
  case NativeHostBridgeStatus.INVALID:
    return new NativeHostBridgeError("invalid");
  case NativeHostBridgeStatus.UNAVAILABLE:
    return new NativeHostBridgeError("unavailable");
  case NativeHostBridgeStatus.FAILURE:
    return new NativeHostBridgeError("provider-failure");
  default:
    return new NativeHostBridgeError("protocol");
  }
}

export function requireWorkerBody(body: Uint8Array<ArrayBufferLike>): void {
  if (body.byteLength === 0 || body.byteLength > NATIVE_HOST_BRIDGE_MAX_WORKER_BODY) {
    throw new NativeHostBridgeError("invalid");
  }
}

export function requireNativeHostProviderCleanupBody(
  body: Uint8Array<ArrayBufferLike>,
): void {
  if (
    body.byteLength <= NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE ||
    body.byteLength > NATIVE_HOST_BRIDGE_MAX_WORKER_BODY +
      NATIVE_HOST_BRIDGE_PROVIDER_CLEANUP_PREFIX_SIZE
  ) {
    throw new NativeHostBridgeError("invalid");
  }
}

function enumValue(value: object, candidate: number): boolean {
  return Object.values(value).some((entry) => entry === candidate);
}
