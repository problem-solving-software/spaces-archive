import { NativeHostBridgeError } from "./native-host-bridge-error.ts";

export class BodyWriter {
  readonly #bytes: number[] = [];

  uint8(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new NativeHostBridgeError("malformed");
    }
    this.#bytes.push(value);
  }

  uint16(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new NativeHostBridgeError("malformed");
    }
    this.#bytes.push((value >>> 8) & 0xff, value & 0xff);
  }

  uint32(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw new NativeHostBridgeError("malformed");
    }
    this.#bytes.push(
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    );
  }

  uint64(value: bigint): void {
    if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
      throw new NativeHostBridgeError("malformed");
    }
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
      this.#bytes.push(Number((value >> shift) & 0xffn));
    }
  }

  raw(value: Uint8Array): void {
    this.#bytes.push(...value);
  }

  text(value: string, maximumBytes: number): void {
    const encoded = new TextEncoder().encode(value);
    if (value.length === 0 || encoded.byteLength > maximumBytes ||
        new TextDecoder("utf-8", { fatal: true }).decode(encoded) !== value) {
      throw new NativeHostBridgeError("malformed");
    }
    this.bytes(encoded, maximumBytes);
  }

  bytes(value: Uint8Array, maximumBytes: number): void {
    if (value.byteLength > maximumBytes || value.byteLength > 0xffff) {
      throw new NativeHostBridgeError("malformed");
    }
    this.uint16(value.byteLength);
    this.#bytes.push(...value);
  }

  finish(): Uint8Array {
    return new Uint8Array(this.#bytes);
  }
}

export class BodyReader {
  #offset = 0;

  constructor(readonly value: Uint8Array) {}

  uint8(): number {
    this.require(1);
    return this.value[this.#offset++] ?? 0;
  }

  uint16(): number {
    this.require(2);
    const result = ((this.value[this.#offset] ?? 0) << 8) |
      (this.value[this.#offset + 1] ?? 0);
    this.#offset += 2;
    return result;
  }

  uint32(): number {
    this.require(4);
    const view = new DataView(this.value.buffer, this.value.byteOffset + this.#offset, 4);
    const result = view.getUint32(0, false);
    this.#offset += 4;
    return result;
  }

  uint64(): bigint {
    this.require(8);
    const view = new DataView(this.value.buffer, this.value.byteOffset + this.#offset, 8);
    const result = view.getBigUint64(0, false);
    this.#offset += 8;
    return result;
  }

  bytes(maximumBytes: number): Uint8Array {
    const length = this.uint16();
    if (length > maximumBytes) throw new NativeHostBridgeError("malformed");
    this.require(length);
    const result = this.value.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return result;
  }

  raw(length: number): Uint8Array {
    this.require(length);
    const result = this.value.slice(this.#offset, this.#offset + length);
    this.#offset += length;
    return result;
  }

  text(maximumBytes: number): string {
    const encoded = this.bytes(maximumBytes);
    if (encoded.byteLength === 0) throw new NativeHostBridgeError("malformed");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(encoded);
    } catch {
      throw new NativeHostBridgeError("malformed");
    }
  }

  requireEnd(): void {
    if (this.#offset !== this.value.byteLength) throw new NativeHostBridgeError("malformed");
  }

  private require(length: number): void {
    if (length < 0 || this.#offset + length > this.value.byteLength) {
      throw new NativeHostBridgeError("malformed");
    }
  }
}
