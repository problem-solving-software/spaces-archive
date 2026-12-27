import {
  fstatSync,
  read,
  readSync,
  write,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  BodyWriter,
  decodeNativeHostBridgeFrame,
  encodeNativeHostBridgeFrame,
  NATIVE_HOST_BRIDGE_HEADER_SIZE,
  NATIVE_HOST_BRIDGE_MAX_PAYLOAD,
  NativeHostBridgeError,
  type NativeHostBridgeFrame,
  type NativeHostLockIdentity,
} from "./native-host-bridge-protocol.ts";

const MODE_PERMISSIONS = 0o777;
type NativeDescriptorAddon = {
  setCloseOnExec(descriptor: number): number;
  clearSocketTimeouts(descriptor: number): number;
  pollDescriptor(descriptor: number): number;
};
export type NativeDescriptorPollState = "alive" | "closed" | "error";

let loadedNativeDescriptorAddon: NativeDescriptorAddon | undefined;

export function lockIdentity(descriptor: number): NativeHostLockIdentity {
  const status = fstatSync(descriptor, { bigint: true });
  if (
    !status.isFile() || status.nlink !== 1n ||
    Number(status.mode & 0o777n) !== 0o600 ||
    Number(status.uid) !== (process.geteuid?.() ?? process.getuid?.())
  ) {
    throw new NativeHostBridgeError("protocol");
  }
  return {
    device: status.dev,
    inode: status.ino,
    userId: Number(status.uid),
    permissions: Number(status.mode & BigInt(MODE_PERMISSIONS)),
    linkCount: Number(status.nlink),
  };
}

export function encodeLockIdentity(identity: NativeHostLockIdentity): Uint8Array {
  const writer = new BodyWriter();
  writer.uint64(identity.device);
  writer.uint64(identity.inode);
  writer.uint32(identity.userId);
  writer.uint16(identity.permissions);
  writer.uint16(identity.linkCount);
  return writer.finish();
}

export function equalLockIdentity(left: NativeHostLockIdentity, right: NativeHostLockIdentity): boolean {
  return left.device === right.device && left.inode === right.inode &&
    left.userId === right.userId && left.permissions === right.permissions &&
    left.linkCount === right.linkCount;
}

export function readFrame(descriptor: number): NativeHostBridgeFrame {
  const prefix = readExact(descriptor, 4);
  const length = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength).getUint32(0, false);
  if (length < NATIVE_HOST_BRIDGE_HEADER_SIZE || length > NATIVE_HOST_BRIDGE_MAX_PAYLOAD) {
    throw new NativeHostBridgeError("malformed");
  }
  const payload = readExact(descriptor, length);
  const encoded = new Uint8Array(4 + length);
  encoded.set(prefix);
  encoded.set(payload, 4);
  return decodeNativeHostBridgeFrame(encoded);
}

export async function readFrameAsync(descriptor: number): Promise<NativeHostBridgeFrame> {
  const prefix = await readExactAsync(descriptor, 4);
  const length = new DataView(
    prefix.buffer,
    prefix.byteOffset,
    prefix.byteLength,
  ).getUint32(0, false);
  if (length < NATIVE_HOST_BRIDGE_HEADER_SIZE || length > NATIVE_HOST_BRIDGE_MAX_PAYLOAD) {
    throw new NativeHostBridgeError("malformed");
  }
  const payload = await readExactAsync(descriptor, length);
  const encoded = new Uint8Array(4 + length);
  encoded.set(prefix);
  encoded.set(payload, 4);
  return decodeNativeHostBridgeFrame(encoded);
}

export function writeFrame(descriptor: number, frame: NativeHostBridgeFrame): void {
  const encoded = encodeNativeHostBridgeFrame(frame);
  let offset = 0;
  while (offset < encoded.byteLength) {
    const written = writeSync(descriptor, encoded, offset, encoded.byteLength - offset);
    if (written <= 0) throw new NativeHostBridgeError("closed");
    offset += written;
  }
}

export async function writeFrameAsync(
  descriptor: number,
  frame: NativeHostBridgeFrame,
): Promise<void> {
  const encoded = encodeNativeHostBridgeFrame(frame);
  let offset = 0;
  while (offset < encoded.byteLength) {
    const written = await new Promise<number>((resolve, reject) => {
      write(
        descriptor,
        encoded,
        offset,
        encoded.byteLength - offset,
        (error, count) => error === null ? resolve(count) : reject(error),
      );
    });
    if (written === 0) throw new NativeHostBridgeError("closed");
    offset += written;
  }
}

function readExact(descriptor: number, length: number): Uint8Array {
  const value = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(descriptor, value, offset, length - offset, null);
    if (read === 0) throw new NativeHostBridgeError("closed");
    offset += read;
  }
  return value;
}

async function readExactAsync(descriptor: number, length: number): Promise<Uint8Array> {
  const value = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const count = await new Promise<number>((resolve, reject) => {
      read(
        descriptor,
        value,
        offset,
        length - offset,
        null,
        (error, readCount) => error === null ? resolve(readCount) : reject(error),
      );
    });
    if (count === 0) throw new NativeHostBridgeError("closed");
    offset += count;
  }
  return value;
}

export function setCloseOnExec(descriptor: number): void {
  try {
    if (nativeDescriptorAddon().setCloseOnExec(descriptor) !== 0) {
      throw new NativeHostBridgeError("native-addon");
    }
  } catch (error) {
    if (error instanceof NativeHostBridgeError) throw error;
    throw new NativeHostBridgeError("native-addon");
  }
}

export function clearSocketTimeouts(descriptor: number): void {
  try {
    if (nativeDescriptorAddon().clearSocketTimeouts(descriptor) !== 0) {
      throw new NativeHostBridgeError("native-addon");
    }
  } catch (error) {
    if (error instanceof NativeHostBridgeError) throw error;
    throw new NativeHostBridgeError("native-addon");
  }
}

export function pollDescriptor(descriptor: number): NativeDescriptorPollState {
  try {
    const result = nativeDescriptorAddon().pollDescriptor(descriptor);
    if (result === 0) return "alive";
    if (result === 1) return "closed";
    if (result === 2) return "error";
    throw new NativeHostBridgeError("native-addon");
  } catch (error) {
    if (error instanceof NativeHostBridgeError) throw error;
    throw new NativeHostBridgeError("native-addon");
  }
}

function nativeDescriptorAddon(): NativeDescriptorAddon {
  if (loadedNativeDescriptorAddon) return loadedNativeDescriptorAddon;
  const addonModule: { exports: unknown } = { exports: {} };
  process.dlopen(
    addonModule,
    join(dirname(process.execPath), "SpacesHostFD.node"),
  );
  loadedNativeDescriptorAddon = addonModule.exports as NativeDescriptorAddon;
  return loadedNativeDescriptorAddon;
}
