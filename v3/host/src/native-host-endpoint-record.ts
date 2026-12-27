import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";

const ENDPOINT_FILE_NAME = "host-endpoint.v1";
const RECORD_SIZE = 8;
const MAGIC = Uint8Array.of(0x53, 0x50, 0x45, 0x50); // SPEP

export class NativeHostEndpointRecordError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NativeHostEndpointRecordError";
  }
}

/**
 * Publishes deployment-local discovery only. This record is never an
 * authentication credential or proof of Host identity.
 */
export class NativeHostEndpointRecord {
  readonly #runtimeDirectory: string;
  readonly #path: string;

  constructor(runtimeDirectory: string) {
    if (runtimeDirectory.length === 0 || !runtimeDirectory.startsWith("/")) {
      throw new NativeHostEndpointRecordError("runtime directory is unsafe");
    }
    this.#runtimeDirectory = runtimeDirectory;
    this.#path = join(runtimeDirectory, ENDPOINT_FILE_NAME);
  }

  publish(port: number): void {
    requirePort(port);
    const directory = this.#openRuntimeDirectory();
    const temporaryPath = join(
      this.#runtimeDirectory,
      `.${ENDPOINT_FILE_NAME}.${crypto.randomUUID().toLowerCase()}.tmp`,
    );
    let temporary: number | undefined;
    let renamed = false;
    try {
      temporary = openSync(
        temporaryPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      const encoded = encode(port);
      let offset = 0;
      while (offset < encoded.byteLength) {
        const count = writeSync(temporary, encoded, offset, encoded.byteLength - offset);
        if (count < 1) throw new NativeHostEndpointRecordError("endpoint write failed");
        offset += count;
      }
      requireRecordStatus(fstatSync(temporary));
      fsyncSync(temporary);
      renameSync(temporaryPath, this.#path);
      renamed = true;
      fsyncSync(directory);
    } catch (error) {
      throw normalize("endpoint publication failed", error);
    } finally {
      if (temporary !== undefined) closeSync(temporary);
      if (!renamed) {
        try {
          unlinkSync(temporaryPath);
        } catch {
          // The exclusive temporary may not have been created.
        }
      }
      closeSync(directory);
    }
  }

  currentPort(): number | undefined {
    const directory = this.#openRuntimeDirectory();
    let descriptor: number | undefined;
    try {
      descriptor = openSync(
        this.#path,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    } catch (error) {
      closeSync(directory);
      if (isMissing(error)) return undefined;
      if (isCode(error, "ELOOP") || isCode(error, "EISDIR") || isCode(error, "ENOTDIR")) {
        throw new NativeHostEndpointRecordError("endpoint record is unsafe", { cause: error });
      }
      throw normalize("endpoint read failed", error);
    }
    try {
      const before = fstatSync(descriptor);
      requireRecordStatus(before);
      const bytes = readFileSync(descriptor);
      const after = fstatSync(descriptor);
      requireSameRecord(before, after);
      const named = lstatSync(this.#path);
      requireSameRecord(before, named);
      return decode(bytes);
    } catch (error) {
      throw normalize("endpoint read failed", error);
    } finally {
      closeSync(descriptor);
      closeSync(directory);
    }
  }

  remove(): void {
    const port = this.currentPort();
    if (port === undefined) return;
    void port;
    const before = lstatSync(this.#path);
    requireRecordStatus(before);
    const directory = this.#openRuntimeDirectory();
    try {
      const current = lstatSync(this.#path);
      requireSameRecord(before, current);
      unlinkSync(this.#path);
      fsyncSync(directory);
    } catch (error) {
      throw normalize("endpoint removal failed", error);
    } finally {
      closeSync(directory);
    }
  }

  #openRuntimeDirectory(): number {
    let descriptor: number;
    try {
      descriptor = openSync(
        this.#runtimeDirectory,
        constants.O_RDONLY |
          constants.O_DIRECTORY |
          constants.O_NOFOLLOW,
      );
    } catch (error) {
      throw normalize("runtime directory is unsafe", error);
    }
    const status = fstatSync(descriptor);
    if (
      !status.isDirectory() ||
      status.uid !== process.geteuid?.() ||
      (status.mode & 0o777) !== 0o700
    ) {
      closeSync(descriptor);
      throw new NativeHostEndpointRecordError("runtime directory is unsafe");
    }
    return descriptor;
  }
}

function encode(port: number): Uint8Array {
  return Uint8Array.of(...MAGIC, 0x00, 0x01, port >>> 8, port & 0xff);
}

function decode(bytes: Uint8Array): number {
  if (
    bytes.byteLength !== RECORD_SIZE ||
    bytes[0] !== MAGIC[0] ||
    bytes[1] !== MAGIC[1] ||
    bytes[2] !== MAGIC[2] ||
    bytes[3] !== MAGIC[3] ||
    bytes[4] !== 0 ||
    bytes[5] !== 1
  ) {
    throw new NativeHostEndpointRecordError("endpoint record is malformed");
  }
  const port = (bytes[6]! << 8) | bytes[7]!;
  requirePort(port);
  return port;
}

function requirePort(port: number): void {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new NativeHostEndpointRecordError("endpoint port is invalid");
  }
}

function requireRecordStatus(status: Stats): void {
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    status.uid !== process.geteuid?.() ||
    status.nlink !== 1 ||
    (status.mode & 0o777) !== 0o600 ||
    status.size !== RECORD_SIZE
  ) {
    throw new NativeHostEndpointRecordError("endpoint record is unsafe");
  }
}

function requireSameRecord(
  before: Stats,
  after: Stats,
): void {
  requireRecordStatus(after);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mode !== after.mode ||
    before.uid !== after.uid ||
    before.nlink !== after.nlink ||
    before.size !== after.size
  ) {
    throw new NativeHostEndpointRecordError("endpoint record changed during access");
  }
}

function normalize(message: string, error: unknown): NativeHostEndpointRecordError {
  return error instanceof NativeHostEndpointRecordError
    ? error
    : new NativeHostEndpointRecordError(message, { cause: error });
}

function isMissing(error: unknown): boolean {
  return isCode(error, "ENOENT");
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
